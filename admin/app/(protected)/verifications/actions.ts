'use server';

import { revalidatePath } from 'next/cache';
import { createAdminClient, requirePermission } from '../../../lib/admin';
import { approvalPatch } from '../../../lib/verificationLevel';
import { logAdminAction } from '../../../lib/audit';

type BulkResult = { error?: string; success?: boolean; count?: number };

/** Approves or rejects several pending submissions in one action.
 * Processed sequentially (not in parallel) - this only ever runs against
 * a small, admin-selected batch, and sequential writes are simpler to
 * reason about than partial-failure handling across concurrent ones. */
export async function bulkReviewVerifications(ids: string[], decision: 'approved' | 'rejected', reason: string): Promise<BulkResult> {
  const admin = await requirePermission('verifications');
  if (!admin) return { error: 'Only signed-in admins can do this.' };
  if (ids.length === 0) return { error: 'Nothing selected.' };
  if (decision === 'rejected' && !reason.trim()) return { error: 'A rejection reason is required for a bulk reject.' };

  const adminClient = createAdminClient();
  let count = 0;

  // Read all the selected submissions once, not one at a time.
  const { data: submissions, error: listError } = await adminClient
    .from('provider_verifications')
    .select('id, provider_id, status, verification_type')
    .in('id', ids);
  if (listError) return { error: listError.message };
  const byId = new Map((submissions ?? []).map((s) => [s.id as string, s]));

  for (const id of ids) {
    const submission = byId.get(id);
    if (!submission || submission.status !== 'pending') continue;

    const { error } = await adminClient
      .from('provider_verifications')
      .update({
        status: decision,
        note: decision === 'rejected' ? reason : null,
        reviewed_by: admin.id,
        reviewed_at: new Date().toISOString(),
      })
      .eq('id', id)
      .eq('status', 'pending');
    if (error) continue;

    if (decision === 'approved') {
      const { data: profile, error: readError } = await adminClient
        .from('profiles').select('verification_level').eq('id', submission.provider_id).maybeSingle();
      const { error: profileError } = readError
        ? { error: readError }
        : await adminClient
          .from('profiles')
          .update(approvalPatch(submission.verification_type, profile?.verification_level))
          .eq('id', submission.provider_id);
      if (profileError) {
        // Put it back in the queue so it is not shown as approved.
        await adminClient.from('provider_verifications').update({ status: 'pending', reviewed_by: null, reviewed_at: null }).eq('id', id);
        return { error: `Approved ${count}, then failed: ${profileError.message}` };
      }
    }

    count += 1;
  }

  if (count === 0) return { error: 'None of the selected submissions were still pending.' };

  await logAdminAction(admin, decision === 'approved' ? 'BULK_APPROVED_VERIFICATIONS' : 'BULK_REJECTED_VERIFICATIONS', {
    targetType: 'provider_verification',
    note: `${count} submission${count === 1 ? '' : 's'}${decision === 'rejected' ? `: ${reason}` : ''}`,
  });

  revalidatePath('/verifications');
  return { success: true, count };
}
