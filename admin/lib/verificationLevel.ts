const ORDER = ['IDENTITY', 'PROFESSION', 'EXPERIENCE', 'SOLID_CONNECT'];

/** The profile changes an approval of `type` makes, given the current level.
 * A lower approval never replaces a higher level. */
export function approvalPatch(type: string | null | undefined, currentLevel: string | null | undefined) {
  const wanted = ORDER.includes(type ?? '') ? (type as string) : 'IDENTITY';
  const rank = (name: string) => ORDER.findIndex((t) => `${t}_VERIFIED` === name);
  const level = rank(`${wanted}_VERIFIED`) >= rank(currentLevel ?? '') ? `${wanted}_VERIFIED` : (currentLevel as string);
  return {
    provider_verified: true,
    verification_level: level,
    ...(wanted === 'SOLID_CONNECT' ? { provider_certified: true } : {}),
  };
}
