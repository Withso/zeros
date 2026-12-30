// The queue pages reopen one conversation, including the cloud-wait view.
// Sign-in starts a separate conversation in the same browser storage.
export function subscriptionChatId(provider: string, params: URLSearchParams) {
  return params.has("queue") ? `chat-${provider}` : `subscription-${provider}`;
}
