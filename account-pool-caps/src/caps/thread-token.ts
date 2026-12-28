/**
 * A picked thread presents `<machine token>.<thread id>`, so the hub knows
 * which thread a request belongs to. Machine tokens are base64url and hold no
 * dot. Other threads present the plain token, as upstream's do.
 */
export function threadToken(token: string, threadId: string): string {
  return `${token}.${threadId}`;
}

export function splitThreadToken(presented: string): {
  token: string;
  threadId: string | null;
} {
  const dot = presented.indexOf(".");
  return dot === -1
    ? { token: presented, threadId: null }
    : { token: presented.slice(0, dot), threadId: presented.slice(dot + 1) };
}
