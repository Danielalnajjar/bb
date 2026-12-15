export function listenForRightCommand(
  onTap: (withLeftCommand: boolean) => void,
  active: () => boolean,
) {
  let leftHeld = false;
  let armed: "alone" | "withLeft" | null = null;
  const reset = () => {
    leftHeld = false;
    armed = null;
  };
  const disarm = () => {
    armed = null;
  };
  const down = (event: KeyboardEvent) => {
    if (event.code === "MetaLeft") leftHeld = true;
    else if (!event.metaKey) leftHeld = false;
    armed =
      event.code === "MetaRight" &&
      !event.repeat &&
      !event.isComposing &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      active()
        ? leftHeld
          ? "withLeft"
          : "alone"
        : null;
  };
  const up = (event: KeyboardEvent) => {
    if (event.code === "MetaLeft") {
      leftHeld = false;
      if (armed === "withLeft") return;
    }
    const tap =
      event.code === "MetaRight" &&
      (armed === "withLeft" || (armed === "alone" && !event.metaKey))
        ? armed
        : null;
    disarm();
    if (tap && active()) onTap(tap === "withLeft");
  };
  window.addEventListener("keydown", down, true);
  window.addEventListener("keyup", up, true);
  window.addEventListener("pointerdown", disarm, true);
  window.addEventListener("wheel", disarm, true);
  window.addEventListener("blur", reset);
  return () => {
    window.removeEventListener("keydown", down, true);
    window.removeEventListener("keyup", up, true);
    window.removeEventListener("pointerdown", disarm, true);
    window.removeEventListener("wheel", disarm, true);
    window.removeEventListener("blur", reset);
  };
}
