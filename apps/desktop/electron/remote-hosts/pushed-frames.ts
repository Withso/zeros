/** What a computer sends by itself while a connection runs, over any carrier. The session takes each of them (controller.ts), and
 * the Relay carrier ends the connection for anything else (controller-relay.ts). */
const PUSHED = ["event", "grant", "access", "handout", "preview"] as const;
export type PushedFrame = typeof PUSHED[number];
export const isPushed = (type: unknown): type is PushedFrame => (PUSHED as readonly unknown[]).includes(type);
