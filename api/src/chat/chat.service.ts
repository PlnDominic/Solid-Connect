import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';
import type { CreateThreadDto, SendMessageDto } from './dto/chat.dto';

type DirectThread = {
  id: string;
  customer_hidden_at: string | null;
  provider_hidden_at: string | null;
};

@Injectable()
export class ChatService {
  constructor(private readonly supabase: SupabaseService) {}

  async listThreads(userId: string, role: 'customer' | 'provider') {
    const column = role === 'customer' ? 'customer_id' : 'provider_id';
    const hiddenColumn = role === 'customer' ? 'customer_hidden_at' : 'provider_hidden_at';
    const { data, error } = await this.supabase.client
      .from('chat_threads')
      .select('*')
      .eq(column, userId)
      .is(hiddenColumn, null)
      .order('created_at', { ascending: false });
    if (error) throw new BadRequestException({ code: 'THREAD_LIST_FAILED', message: error.message });
    return data ?? [];
  }

  async countUnread(userId: string, role: 'customer' | 'provider') {
    const { data, error } = await this.supabase.client.rpc('count_unread_threads', {
      p_user_id: userId,
      p_role: role,
    });
    if (error) throw new BadRequestException({ code: 'THREAD_LIST_FAILED', message: error.message });
    return Number(data ?? 0);
  }

  async getThread(threadId: string, userId: string) {
    const { data, error } = await this.supabase.client
      .from('chat_threads')
      .select('*')
      .eq('id', threadId)
      .maybeSingle();
    if (error) throw new BadRequestException({ code: 'THREAD_LOOKUP_FAILED', message: error.message });
    if (!data) throw new NotFoundException({ code: 'THREAD_NOT_FOUND', message: 'Thread not found.' });
    if (data.customer_id !== userId && data.provider_id !== userId) {
      throw new ForbiddenException({ code: 'NOT_THREAD_PARTICIPANT', message: 'Not a participant.' });
    }
    return data;
  }

  async ensureThread(userId: string, dto: CreateThreadDto) {
    const customerId = dto.asRole === 'customer' ? userId : dto.peerId;
    const providerId = dto.asRole === 'provider' ? userId : dto.peerId;

    if (dto.requestId) {
      const { data: existing } = await this.supabase.client
        .from('chat_threads')
        .select('*')
        .eq('request_id', dto.requestId)
        .eq('provider_id', providerId)
        .maybeSingle();
      if (existing) {
        if (existing.customer_id !== customerId) {
          throw new ForbiddenException({ code: 'THREAD_MISMATCH', message: 'Thread participants mismatch.' });
        }
        return existing;
      }
    }

    await this.assertMayOpen(customerId, providerId, dto);

    // A direct chat has no request or job: reuse the one these two have.
    if (!dto.requestId && !dto.jobId) {
      const { data: existing } = (await this.supabase.client
        .from('chat_threads')
        .select('*')
        .eq('customer_id', customerId)
        .eq('provider_id', providerId)
        .is('request_id', null)
        .is('job_id', null)
        .is('job_post_id', null)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()) as { data: DirectThread | null };
      if (existing) {
        const column = dto.asRole === 'customer' ? 'customer_hidden_at' : 'provider_hidden_at';
        if (existing[column]) {
          await this.supabase.client.from('chat_threads').update({ [column]: null }).eq('id', existing.id);
        }
        return existing;
      }
    }

    const { data, error } = await this.supabase.client
      .from('chat_threads')
      .insert({
        request_id: dto.requestId ?? null,
        job_id: dto.jobId ?? null,
        customer_id: customerId,
        provider_id: providerId,
      })
      .select('*')
      .single();
    if (error) throw new BadRequestException({ code: 'THREAD_CREATE_FAILED', message: error.message });
    return data;
  }

  /** This service writes with the server key, so it repeats the database's
   * rules for who may open a chat. */
  private async assertMayOpen(customerId: string, providerId: string, dto: CreateThreadDto) {
    const refuse = (): never => {
      throw new ForbiddenException({ code: 'THREAD_NOT_ALLOWED', message: 'You cannot open this chat.' });
    };
    if (customerId === providerId) refuse();
    const db = this.supabase.client;

    const { data: provider } = await db
      .from('profiles').select('role, provider_category').eq('id', providerId).maybeSingle();
    if (!provider || (provider.role !== 'provider' && !provider.provider_category)) refuse();

    const { data: blocks } = await db
      .from('user_blocks')
      .select('blocker_id')
      .in('blocker_id', [customerId, providerId])
      .in('blocked_id', [customerId, providerId])
      .limit(1);
    if (blocks?.length) refuse();

    if (dto.jobId) {
      const { data: job } = await db.from('jobs').select('customer_id, provider_id').eq('id', dto.jobId).maybeSingle();
      if (!job || job.customer_id !== customerId || job.provider_id !== providerId) refuse();
    }
    if (dto.requestId) {
      const { data: request } = await db
        .from('service_requests').select('customer_id').eq('id', dto.requestId).maybeSingle();
      if (!request || request.customer_id !== customerId) refuse();
    }
    // A provider can only start a chat about a job they share.
    if (dto.asRole === 'provider' && !dto.jobId) refuse();
  }

  async listMessages(threadId: string, userId: string) {
    await this.getThread(threadId, userId);
    const { data, error } = await this.supabase.client
      .from('chat_messages')
      .select('*')
      .eq('thread_id', threadId)
      .order('created_at', { ascending: false })
      // Newest first so the row cap can never cut off the latest messages.
      .limit(1000);
    if (error) throw new BadRequestException({ code: 'MESSAGE_LIST_FAILED', message: error.message });
    return (data ?? []).reverse();
  }

  async sendMessage(threadId: string, userId: string, dto: SendMessageDto) {
    const thread = await this.getThread(threadId, userId);
    const senderRole = thread.customer_id === userId ? 'customer' : 'provider';
    const text = dto.text?.trim() || null;
    if (!text && !dto.imageUrl && !dto.audioUrl) {
      throw new BadRequestException({ code: 'EMPTY_MESSAGE', message: 'Message text, an image or a voice note is required.' });
    }

    const { data, error } = await this.supabase.client
      .from('chat_messages')
      .insert({
        thread_id: threadId,
        sender_id: userId,
        sender_role: senderRole,
        text,
        image_url: dto.imageUrl ?? null,
        audio_url: dto.audioUrl ?? null,
        audio_duration_seconds: dto.audioDurationSeconds == null ? null : Math.round(dto.audioDurationSeconds),
      })
      .select('*')
      .single();
    if (error) throw new BadRequestException({ code: 'MESSAGE_SEND_FAILED', message: error.message });
    return data;
  }

  /** Marks every message the *other* participant sent as read - see
   * mark_thread_read()'s own comment in 0033 for why this goes through a
   * security-definer RPC rather than a direct update. */
  async markThreadRead(threadId: string, userId: string) {
    await this.getThread(threadId, userId);
    const { error } = await this.supabase.client.rpc('mark_thread_read', {
      p_thread_id: threadId,
      p_reader_id: userId,
    });
    if (error) throw new BadRequestException({ code: 'MARK_READ_FAILED', message: error.message });
  }

  /** "Delete chat" - hides the thread from only the caller's own side
   * (see 0040_chat_thread_hide.sql for why this is a hide, not a real
   * delete: the row is shared by both participants, so removing it
   * outright would also erase the other person's conversation). */
  async hideThread(threadId: string, userId: string) {
    const thread = await this.getThread(threadId, userId);
    const column = thread.customer_id === userId ? 'customer_hidden_at' : 'provider_hidden_at';
    const { error } = await this.supabase.client
      .from('chat_threads')
      .update({ [column]: new Date().toISOString() })
      .eq('id', threadId);
    if (error) throw new BadRequestException({ code: 'THREAD_HIDE_FAILED', message: error.message });
  }
}
