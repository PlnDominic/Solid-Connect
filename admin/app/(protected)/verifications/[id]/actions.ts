'use server';
import { revalidatePath } from 'next/cache';
import { createAdminClient, requirePermission } from '../../../../lib/admin';
import { approvalPatch } from '../../../../lib/verificationLevel';
import { logAdminAction } from '../../../../lib/audit';

export async function reviewVerification(id: string, decision: 'approved' | 'rejected', formData: FormData) {
  const note = String(formData.get('note') ?? '').trim();
  if (decision === 'rejected' && !note) return { error: 'A rejection reason is required.' };
  const admin = await requirePermission('verifications');
  if (!admin) return { error: 'This account cannot review submissions.' };
  const adminClient = createAdminClient();
  const { data: submission } = await adminClient
    .from('provider_verifications')
    .select('provider_id,status,verification_type')
    .eq('id', id)
    .maybeSingle();
  if (!submission || submission.status !== 'pending') return { error: 'This submission has already been reviewed.' };
  const { error } = await adminClient
    .from('provider_verifications')
    .update({
      status: decision,
      note: decision === 'rejected' ? note : null,
      reviewed_by: admin.id,
      reviewed_at: new Date().toISOString(),
    })
    .eq('id', id)
    .eq('status', 'pending');
  if (error) return { error: error.message };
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
      await adminClient.from('provider_verifications').update({ status: 'pending', reviewed_by: null, reviewed_at: null }).eq('id', id);
      return { error: profileError.message };
    }
  }
  await logAdminAction(
    admin,
    decision === 'approved' ? 'APPROVED_VERIFICATION' : 'REJECTED_VERIFICATION',
    { targetType: 'provider_verification', targetId: id, note: decision === 'rejected' ? note : undefined },
  );
  revalidatePath('/verifications');
  revalidatePath(`/verifications/${id}`);
  return { success: true };
}
