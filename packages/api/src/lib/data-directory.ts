import path from "node:path";

/**
 * Directory for the control plane's own files: the generated boot secret and
 * the agent's resumable session transcripts. The database lives in Postgres,
 * so this directory and the project workspaces are the only state that needs
 * a persistent volume.
 */
export function resolveDataDirectory(
  environment: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  return path.resolve(cwd, environment.QUILLRA_DATA_DIR?.trim() || "data");
}
