import { vibrateDone, type RestAlert } from "./timer";

// The end-of-rest alert: a chime, a full-screen flash, and vibration where the phone supports it.

let audio: AudioContext | null = null;

// iPhones only allow sound that a tap has unlocked, so call this directly from a tap handler.
// It also wakes the sound up again after iOS pauses it in the background.
export function unlockSound(): void {
  try {
    if (!audio) {
      // "ambient" lets music keep playing. It also follows the iPhone's silent switch.
      const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
      if (session) session.type = "ambient";
      audio = new AudioContext();
    }
    if (audio.state !== "running") void audio.resume().catch(() => undefined);
  } catch {
    /* no sound support */
  }
}

function chime(context: AudioContext): void {
  [880, 1175, 1568].forEach((frequency, index) => {
    const start = context.currentTime + 0.02 + index * 0.2;
    const tone = context.createOscillator();
    const volume = context.createGain();
    tone.frequency.value = frequency;
    volume.gain.setValueAtTime(0.0001, start);
    volume.gain.exponentialRampToValueAtTime(0.6, start + 0.02);
    volume.gain.exponentialRampToValueAtTime(0.0001, start + 0.45);
    tone.connect(volume).connect(context.destination);
    tone.start(start);
    tone.stop(start + 0.5);
  });
}

async function playChime(): Promise<void> {
  if (!audio) return;
  const asked = Date.now();
  try {
    if (audio.state !== "running") await audio.resume();
    // If the sound only woke up at a later tap, the moment has passed.
    if (Date.now() - asked < 2000) chime(audio);
  } catch {
    /* sound blocked; the flash still shows */
  }
}

const FLASH_MS = 4000;
let flashTimer = 0;

export function hideRestFlash(): void {
  window.clearTimeout(flashTimer);
  document.querySelector(".rest-flash")?.remove();
}

function showRestFlash(): void {
  hideRestFlash();
  const flash = document.createElement("div");
  flash.className = "rest-flash";
  flash.setAttribute("role", "alert");
  flash.innerHTML = "<strong>Rest Over</strong><span>Start your next set</span>";
  flash.addEventListener("click", hideRestFlash);
  // Outside #app, so a re-render doesn't cut it short.
  document.body.append(flash);
  flashTimer = window.setTimeout(hideRestFlash, FLASH_MS);
}

export function alertRestOver(kind: RestAlert): void {
  if (kind === "none") return;
  showRestFlash();
  if (kind === "full") {
    vibrateDone();
    void playChime();
  }
}
