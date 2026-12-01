const paths = {
  side: <><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M9 3v18" /></>,
  search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>,
  chatPlus: <><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /><path d="M12 7v6M9 10h6" /></>,
  filePlus: <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6M12 18v-6M9 15h6" /></>,
  sliders: <><path d="M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3M14 2v4M8 10v4M16 18v4" /></>,
  down: <><path d="m6 9 6 6 6-6" /></>,
  right: <><path d="m9 18 6-6-6-6" /></>,
  left: <><path d="m15 18-6-6 6-6" /></>,
  x: <><path d="M18 6 6 18M6 6l12 12" /></>,
  plus: <><path d="M12 5v14M5 12h14" /></>,
  stop: <><rect x="7" y="7" width="10" height="10" rx="1" /></>,
  up: <><path d="m6 11 6-6 6 6M12 19V5" /></>,
  clip: <><path d="m21 11-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.5-8.5a3.7 3.7 0 0 1 5.2 5.2l-8.5 8.5a1.8 1.8 0 0 1-2.6-2.6l7.9-7.9" /></>,
  fold: <><path d="m7 20 5-5 5 5M7 4l5 5 5-5" /></>,
  menu: <><path d="M4 7h16M4 12h16M4 17h16" /></>,
  chat: <><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></>,
  file: <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /></>,
  more: <><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></>,
  cmd: <><path d="m5 17 6-5-6-5M13 18h6" /></>,
};

export function Icon({ name, small }: { name: keyof typeof paths; small?: boolean }) {
  return <svg className={small ? "i s" : "i"} viewBox="0 0 24 24" aria-hidden="true">{paths[name]}</svg>;
}
