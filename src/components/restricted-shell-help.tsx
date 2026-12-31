import {
  RESTRICTED_SHELL_DOCS_URL,
  isRestrictedShellMessage,
} from "@/lib/ssh/restricted-shell-text"

/** Docs link shown next to the "no full shell" error in the UI. */
export function RestrictedShellHelp({
  message,
}: {
  message?: string | null
}) {
  if (!isRestrictedShellMessage(message)) return null
  return (
    <p className="mt-1 text-xs">
      <a
        href={RESTRICTED_SHELL_DOCS_URL}
        target="_blank"
        rel="noreferrer"
        className="underline underline-offset-4"
      >
        Use it with a mounted folder
      </a>
    </p>
  )
}
