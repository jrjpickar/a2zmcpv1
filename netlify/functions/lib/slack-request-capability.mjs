// In-process only. HTTP headers cannot create or transfer this capability.
const senders = new WeakMap();
export function markSlackRequest(request, sender) {
  if (/^[UW][A-Z0-9]{2,20}$/.test(sender || '')) senders.set(request, sender);
  return request;
}
export const verifiedSlackSender = request => senders.get(request) || null;
