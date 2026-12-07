/**
 * Where the extension is downloaded from: the GitHub release the
 * extension-release workflow publishes whenever the manifest's version rises.
 * `latest/download/<name>` always resolves to the newest one.
 *
 * The repository is the one updates come from (Administration → Updates,
 * 1430), so renaming it on GitHub and saving the new name there moves these
 * links too.
 */
export function extensionDownloadUrl(repo: string): string {
  return `https://github.com/${repo}/releases/latest/download/helm-extension.zip`;
}

/** Every release, for somebody who needs an older one or the notes. */
export function extensionReleasesUrl(repo: string): string {
  return `https://github.com/${repo}/releases`;
}
