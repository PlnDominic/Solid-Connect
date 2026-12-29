import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, isApiConfigured } from '../lib/api';
import { useRealtimeInvalidate } from '../hooks/useRealtimeInvalidate';
import { supabase } from '../lib/supabase';
import { compressImage } from '../lib/imageCompression';
import type { ChatMessage, ChatThread, Role } from '../types/database';
import { CONTACT_DETAILS_MESSAGE, findContactDetails, type ContactDetailKind } from '../lib/contactDetails';

export async function getOrCreateThread(input: {
  requestId?: string | null;
  jobId?: string | null;
  customerId: string;
  providerId: string;
  /** Whose perspective is the signed-in user. Required for Nest path. */
  asRole: Role;
}): Promise<ChatThread> {
  if (isApiConfigured()) {
    const peerId = input.asRole === 'customer' ? input.providerId : input.customerId;
    const res = await apiFetch<{ data: ChatThread }>('/api/v1/chat/threads', {
      method: 'POST',
      body: JSON.stringify({
        requestId: input.requestId ?? undefined,
        jobId: input.jobId ?? undefined,
        peerId,
        asRole: input.asRole,
      }),
    });
    return res.data;
  }

  if (input.requestId) {
    const { data: existing } = await supabase
      .from('chat_threads')
      .select('*')
      .eq('request_id', input.requestId)
      .eq('provider_id', input.providerId)
      .maybeSingle();
    if (existing) return existing;
  } else if (!input.jobId) {
    // A direct chat has no request or job: reuse the one these two have.
    const { data: existing } = await supabase
      .from('chat_threads')
      .select('*')
      .eq('customer_id', input.customerId)
      .eq('provider_id', input.providerId)
      .is('request_id', null)
      .is('job_id', null)
      .is('job_post_id', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (existing) {
      // Opening it again brings it back if this side had deleted it.
      const column = input.asRole === 'customer' ? 'customer_hidden_at' : 'provider_hidden_at';
      if (existing[column]) await supabase.from('chat_threads').update({ [column]: null }).eq('id', existing.id);
      return existing;
    }
  }
  const { data, error } = await supabase
    .from('chat_threads')
    .insert({
      request_id: input.requestId ?? null,
      job_id: input.jobId ?? null,
      customer_id: input.customerId,
      provider_id: input.providerId,
    })
    .select('*')
    .single();
  if (error) throw error;
  return data;
}

export function useThreadsForRole(userId: string | null, role: Role) {
  const column = role === 'customer' ? 'customer_id' : 'provider_id';
  const hiddenColumn = role === 'customer' ? 'customer_hidden_at' : 'provider_hidden_at';
  const query = useQuery({
    queryKey: ['chatThreads', role, userId, isApiConfigured()],
    queryFn: async (): Promise<ChatThread[]> => {
      if (isApiConfigured()) {
        const res = await apiFetch<{ data: ChatThread[] }>(`/api/v1/chat/threads?role=${role}`);
        return res.data ?? [];
      }
      const { data, error } = await supabase
        .from('chat_threads')
        .select('*')
        .eq(column, userId as string)
        .is(hiddenColumn, null)
        .order('created_at', { ascending: false });
      if (error) throw error;
      return data ?? [];
    },
    enabled: !!userId,
  });

  // A new thread (e.g. created when a quote is accepted) should appear on
  // the chat list without a manual pull-to-refresh.
  useRealtimeInvalidate({
    channel: `chat_threads:${role}:${userId}`,
    table: 'chat_threads',
    filter: userId ? `${column}=eq.${userId}` : undefined,
    events: ['INSERT'],
    queryKeys: [['chatThreads', role, userId]],
    enabled: !!userId,
  });

  return query;
}

const MESSAGE_PAGE = 100;

export function useMessages(threadId: string | null | undefined) {
  const queryClient = useQueryClient();
  const limit = useRef(MESSAGE_PAGE);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const query = useQuery({
    queryKey: ['messages', threadId, isApiConfigured()],
    queryFn: async (): Promise<ChatMessage[]> => {
      if (isApiConfigured()) {
        const res = await apiFetch<{ data: ChatMessage[] }>(`/api/v1/chat/threads/${threadId}/messages`);
        return res.data ?? [];
      }
      const { data, error } = await supabase
        .from('chat_messages')
        .select('*')
        .eq('thread_id', threadId as string)
        // Newest first, so the row cap can never cut off the latest ones.
        .order('created_at', { ascending: false })
        // shortcut: the server returns at most 1000 rows by default, so older
        // ones than that stay out of reach; page by created_at if chats get that long.
        .limit(limit.current);
      if (error) throw error;
      return (data ?? []).reverse();
    },
    enabled: !!threadId,
  });

  const hasEarlier = !isApiConfigured() && (query.data?.length ?? 0) >= limit.current;

  /** Returns false if the older messages could not be loaded. */
  async function loadEarlier(): Promise<boolean> {
    limit.current += MESSAGE_PAGE;
    setLoadingEarlier(true);
    const result = await query.refetch();
    if (result.isError) limit.current -= MESSAGE_PAGE;
    setLoadingEarlier(false);
    return !result.isError;
  }

  // Suffixed with a per-instance id: supabase.channel() reuses an existing
  // channel object for the same topic string, and calling .on() on one
  // that's already subscribed throws - see useRealtimeInvalidate for the
  // same fix applied to its callers.
  const instanceId = useId();

  useEffect(() => {
    if (!threadId) return;
    const channel = supabase
      .channel(`chat_messages:${threadId}:${instanceId}`)
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'chat_messages', filter: `thread_id=eq.${threadId}` },
        (payload) => {
          queryClient.setQueryData<ChatMessage[]>(['messages', threadId, isApiConfigured()], (prev) => {
            const next = payload.new as ChatMessage;
            if (prev?.some((m) => m.id === next.id)) return prev;
            return [...(prev ?? []), next];
          });
        },
      )
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, [threadId, queryClient]);

  return { ...query, hasEarlier, loadEarlier, loadingEarlier };
}

/** The most recent message of each thread, for the chat list's previews and
 * timestamps. One request however many chats there are, refreshed live. */
export function useLatestMessages(threadIds: string[]) {
  const query = useQuery({
    queryKey: ['latestMessages', threadIds],
    queryFn: async (): Promise<Record<string, ChatMessage | null>> => {
      const { data, error } = await supabase
        .from('chat_threads')
        .select('id, chat_messages(*)')
        .in('id', threadIds)
        // Both apply to the messages inside each thread: the newest one only.
        .order('created_at', { referencedTable: 'chat_messages', ascending: false })
        .limit(1, { referencedTable: 'chat_messages' });
      if (error) throw error;
      const rows = (data ?? []) as { id: string; chat_messages: ChatMessage[] }[];
      return Object.fromEntries(rows.map((row) => [row.id, row.chat_messages[0] ?? null]));
    },
    enabled: threadIds.length > 0,
  });

  useRealtimeInvalidate({
    channel: 'latest_messages',
    table: 'chat_messages',
    // Realtime accepts at most 100 values in an `in` filter.
    filter: threadIds.length <= 100 ? `thread_id=in.(${threadIds.join(',')})` : undefined,
    queryKeys: [['latestMessages']],
    enabled: threadIds.length > 0,
  });

  return query;
}

/**
 * True while these two people have a booked job under way (accepted, in
 * progress or awaiting sign-off). Calling from a chat is only offered then:
 * before a booking, the phone number would let them take the deal off
 * Solid Connect - the same reason chat blocks contact details.
 */
export function useHasActiveJobWith(myId: string | null | undefined, peerId: string | null | undefined, myRole: Role | null | undefined) {
  return useQuery({
    queryKey: ['activeJobWith', myId, peerId],
    enabled: !!myId && !!peerId && !!myRole,
    queryFn: async (): Promise<boolean> => {
      const customerId = myRole === 'customer' ? myId : peerId;
      const providerId = myRole === 'customer' ? peerId : myId;
      const { data, error } = await supabase
        .from('jobs')
        .select('id')
        .eq('customer_id', customerId as string)
        .eq('provider_id', providerId as string)
        .in('status', ['accepted', 'in_progress', 'awaiting_completion_confirmation'])
        .limit(1);
      if (error) throw error;
      return (data ?? []).length > 0;
    },
  });
}

/** Thrown when a message holds a phone number or account details. */
export class ContactDetailsBlockedError extends Error {
  constructor(public kind: ContactDetailKind) {
    super(CONTACT_DETAILS_MESSAGE[kind]);
    this.name = 'ContactDetailsBlockedError';
  }
}

export function useSendMessage() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      threadId: string;
      senderId: string;
      senderRole: Role;
      text?: string;
      imageUrl?: string;
      audioUrl?: string;
      audioDurationSeconds?: number;
    }) => {
      const text = input.text?.trim() || undefined;
      // No phone numbers or account details in chat: refuse before
      // sending and flag the attempt for admins (the database strips any
      // that get past this - see 0071).
      const blocked = findContactDetails(text);
      if (blocked) {
        await supabase
          .rpc('flag_contact_details_attempt', { p_thread_id: input.threadId, p_text: text })
          .then(() => undefined, () => undefined);
        throw new ContactDetailsBlockedError(blocked);
      }
      if (isApiConfigured()) {
        const res = await apiFetch<{ data: ChatMessage }>(`/api/v1/chat/threads/${input.threadId}/messages`, {
          method: 'POST',
          body: JSON.stringify({
            text,
            imageUrl: input.imageUrl,
            audioUrl: input.audioUrl,
            audioDurationSeconds: input.audioDurationSeconds,
          }),
        });
        return res.data;
      }
      const { data, error } = await supabase
        .from('chat_messages')
        .insert({
          thread_id: input.threadId,
          sender_id: input.senderId,
          sender_role: input.senderRole,
          text: text ?? null,
          image_url: input.imageUrl ?? null,
          audio_url: input.audioUrl ?? null,
          audio_duration_seconds: input.audioDurationSeconds ?? null,
        })
        .select('*')
        .single();
      if (error) throw error;
      return data as ChatMessage;
    },
    onSuccess: (message) => {
      queryClient.setQueryData<ChatMessage[]>(['messages', message.thread_id, isApiConfigured()], (prev) => {
        if (prev?.some((m) => m.id === message.id)) return prev;
        return [...(prev ?? []), message];
      });
    },
  });
}

/** Uploads one picked photo to the chat-photos bucket under the sender's
 * own folder (matches the RLS policy in 0033, same shape as profile/
 * request photo uploads elsewhere in this codebase) and returns its
 * public URL - the caller still has to actually send it as a message. */
export async function uploadChatPhoto(senderId: string, imageUri: string): Promise<string> {
  const compressedUri = await compressImage(imageUri);
  const response = await fetch(compressedUri);
  const arrayBuffer = await response.arrayBuffer();
  const path = `${senderId}/${Date.now()}.jpg`;
  const { error } = await supabase.storage.from('chat-photos').upload(path, arrayBuffer, { contentType: 'image/jpeg' });
  if (error) throw error;
  const { data } = supabase.storage.from('chat-photos').getPublicUrl(path);
  return data.publicUrl;
}

/** Uploads a recorded voice note to the chat-audio bucket under the sender's
 * own folder and returns its public URL. */
export async function uploadChatAudio(senderId: string, audioUri: string): Promise<string> {
  const response = await fetch(audioUri);
  const arrayBuffer = await response.arrayBuffer();
  const ext = audioUri.split('.').pop() || 'm4a';
  const path = `${senderId}/${Date.now()}.${ext}`;
  const { error } = await supabase.storage.from('chat-audio').upload(path, arrayBuffer, { contentType: 'audio/m4a' });
  if (error) throw error;
  const { data } = supabase.storage.from('chat-audio').getPublicUrl(path);
  return data.publicUrl;
}

/** Marks every message the *other* participant sent in this thread as
 * read - a security-definer RPC rather than a direct update, since
 * chat_messages has no UPDATE policy at all (see mark_thread_read's own
 * comment in 0033). Call this once when a thread is actually opened, not
 * on every render - it's a write, not a read. */
export function useMarkThreadRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { threadId: string; readerId: string }) => {
      if (isApiConfigured()) {
        await apiFetch(`/api/v1/chat/threads/${input.threadId}/read`, { method: 'PATCH' });
        return input.threadId;
      }
      const { error } = await supabase.rpc('mark_thread_read', {
        p_thread_id: input.threadId,
        p_reader_id: input.readerId,
      });
      if (error) throw error;
      return input.threadId;
    },
    // Opening a chat should read as read straight away on the Chats list
    // (its unread dot and bold preview come from this cached latest
    // message), not only once something happens to refetch it.
    onMutate: (input) => {
      queryClient.setQueriesData<Record<string, ChatMessage | null>>({ queryKey: ['latestMessages'] }, (previews) => {
        const latest = previews?.[input.threadId];
        return latest && latest.sender_id !== input.readerId && !latest.read_at
          ? { ...previews, [input.threadId]: { ...latest, read_at: new Date().toISOString() } }
          : previews;
      });
    },
    onSettled: (_data, _error, input) => {
      queryClient.invalidateQueries({ queryKey: ['messages', input.threadId] });
      queryClient.invalidateQueries({ queryKey: ['latestMessages'] });
      queryClient.invalidateQueries({ queryKey: ['unreadChatCount'] });
    },
  });
}

/** "Delete chat" - hides the thread from only the caller's own side. The
 * row and its messages are untouched (see 0040_chat_thread_hide.sql) - a
 * hard delete would also erase the other participant's conversation,
 * since one thread row is shared by both of them. */
export function useHideThread() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { threadId: string; role: Role }) => {
      if (isApiConfigured()) {
        await apiFetch(`/api/v1/chat/threads/${input.threadId}/hide`, { method: 'PATCH' });
        return input;
      }
      const column = input.role === 'customer' ? 'customer_hidden_at' : 'provider_hidden_at';
      const { error } = await supabase
        .from('chat_threads')
        .update({ [column]: new Date().toISOString() })
        .eq('id', input.threadId);
      if (error) throw error;
      return input;
    },
    onSuccess: (_result, vars) => {
      queryClient.invalidateQueries({ queryKey: ['chatThreads', vars.role] });
    },
  });
}
