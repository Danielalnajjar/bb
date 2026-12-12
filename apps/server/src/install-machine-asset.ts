import { resolveMachineInstallers } from "@bb/config/server";

export const {
  script: INSTALL_MACHINE_SCRIPT_PATH,
  windowsScript: INSTALL_MACHINE_WINDOWS_SCRIPT_PATH,
  readScript: readMachineInstaller,
} = resolveMachineInstallers(import.meta.url);
