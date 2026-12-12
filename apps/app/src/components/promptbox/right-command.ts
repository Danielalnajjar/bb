export function listenForRightCommand(
  onTap: () => void,
  active: () => boolean,
) {
  let armed = false;
  const disarm = () => {
    armed = false;
  };
  const down = (event: KeyboardEvent) => {
    armed =
      event.code === "MetaRight" &&
      !event.repeat &&
      !event.isComposing &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      active();
  };
  const up = (event: KeyboardEvent) => {
    const tap = armed && event.code === "MetaRight" && !event.metaKey;
    disarm();
    if (tap && active()) onTap();
  };
  window.addEventListener("keydown", down, true);
  window.addEventListener("keyup", up, true);
  window.addEventListener("pointerdown", disarm, true);
  window.addEventListener("wheel", disarm, true);
  window.addEventListener("blur", disarm);
  return () => {
    window.removeEventListener("keydown", down, true);
    window.removeEventListener("keyup", up, true);
    window.removeEventListener("pointerdown", disarm, true);
    window.removeEventListener("wheel", disarm, true);
    window.removeEventListener("blur", disarm);
  };
}
