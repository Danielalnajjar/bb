export const HOST_DAEMON_PROTOCOL_VERSION = 298 as const;

export const HOST_DAEMON_DESKTOP_BROKER_PROOF_PROTOCOL_VERSION = 248 as const;

export const HOST_DAEMON_ENVIRONMENT_CLEANUP_INSPECTION_PROTOCOL_VERSION =
  249 as const;

export const HOST_DAEMON_COMPATIBLE_PROTOCOL_VERSIONS: readonly number[] = [
  HOST_DAEMON_PROTOCOL_VERSION,
  // Rollback from r11: its daemons speak 299 and refuse to downgrade. They
  // only add a server-to-daemon command this server never sends.
  299,
];

export function isCompatibleHostDaemonProtocolVersion(
  protocolVersion: number,
): boolean {
  return HOST_DAEMON_COMPATIBLE_PROTOCOL_VERSIONS.includes(protocolVersion);
}

export function hostDaemonSupportsDesktopBrokerProof(
  protocolVersion: number,
): boolean {
  return protocolVersion >= HOST_DAEMON_DESKTOP_BROKER_PROOF_PROTOCOL_VERSION;
}

export function hostDaemonSupportsEnvironmentCleanupInspection(
  protocolVersion: number,
): boolean {
  return (
    protocolVersion >=
    HOST_DAEMON_ENVIRONMENT_CLEANUP_INSPECTION_PROTOCOL_VERSION
  );
}

export const HOST_ARTIFACT_MAX_BYTES = 256 * 1024 * 1024;

export const HOST_DAEMON_TERMINAL_EXIT_RETENTION_MS = 30 * 60 * 1000;
