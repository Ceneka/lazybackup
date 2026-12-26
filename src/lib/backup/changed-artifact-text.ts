/** Part of the refusal message; the UI offers the confirmation when it sees it. */
export const CHANGED_ARTIFACT_PHRASE = 'is not the file this run recorded';

export function isChangedArtifactMessage(message: string | null | undefined): boolean {
  return Boolean(message?.includes(`${CHANGED_ARTIFACT_PHRASE}, but it is complete`));
}
