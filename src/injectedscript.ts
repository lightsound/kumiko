export function stripNshCoverageHits(source: string): string {
  return source.replace(/^[ \t]*hits(?:\$\d+)?\[\d+\]\+\+;[ \t]*(?:\r?\n|$)/gm, "");
}

export function serializedInstallerSource(installer: (...args: any[]) => void): string {
  return stripNshCoverageHits(installer.toString());
}
