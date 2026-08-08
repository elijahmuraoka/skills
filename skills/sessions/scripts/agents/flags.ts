/**
 * Returns true if any of `flags` appears in `args` (or as a `--flag=val`
 * prefix). Used by adapter `buildSpawn` to detect whether a user already
 * passed a flag we'd otherwise add by default.
 */
export function alreadyHasFlag(
  args: string[] | undefined,
  ...flags: string[]
): boolean {
  if (!args) return false;
  const delimiter = args.indexOf('--');
  const optionArgs = delimiter === -1 ? args : args.slice(0, delimiter);
  return optionArgs.some((a) =>
    flags.some((f) => a === f || a.startsWith(`${f}=`)),
  );
}
