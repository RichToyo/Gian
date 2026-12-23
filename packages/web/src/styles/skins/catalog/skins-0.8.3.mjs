// The 0.8.3 gradient skins: 7 light pastel and 5 dark rich frames.
// Each definition follows the 0.8.2 gradient skins (derive.mjs): accent,
// neutral (content surfaces) and ink as [L, C, H] / [H, C], and the frame
// spelled out (stops, angle, glow, sidebar text, hover, active, focus and,
// where the default badge would not hold 3:1 on the frame, its badge).
// Middle stops sit on the OKLCH path between the two ends, so the sRGB
// gradient the browser paints does not sag to grey halfway.
//
// Run build-catalog.mjs after editing; it fails when any of the catalog's
// 50 WCAG 2.2 checks misses its minimum on any frame sample.
import { ok } from './derive.mjs';

const gradient = (angle, stops, glow) => ({ angle, stops, glow });

export const SKINS_083 = [
  // ============================ LIGHT ============================
  {
    id: 'peony-mist', name: 'Peony Mist', mode: 'light', partner: 'indigo-slate',
    character: 'A soft frame from lilac lavender into rose pink, like peony petals in morning mist, with a deep plum accent.',
    pairing: 'The plum accent (hue 330) sits between the lilac and rose stops and is the only saturated colour; the pages keep a faint rose cast (hue 330).',
    sidebarWhy: 'Two close pastels only read as a drift of colour on a fixed, opaque ground.',
    accent: [0.49, 0.17, 330], neutral: [330, 0.01], ink: [325, 0.035],
    sidebar: {
      material: 'gradient',
      gradient: gradient(160, [[ok(0.89, 0.07, 300), 0], [ok(0.875, 0.08, 330), 0.5], [ok(0.86, 0.095, 355), 1]],
        { color: [0.97, 0.03, 310, 0.55], at: '0% 0%', size: '60% 40%' }),
      fg: ok(0.25, 0.04, 325), muted: ok(0.39, 0.06, 325),
      hover: ok(0.28, 0.04, 325, 0.07), active: ok(1, 0, 0, 0.6), activeFg: ok(0.21, 0.05, 325),
      focus: ok(0.44, 0.18, 330), badgeBg: ok(0.47, 0.19, 25),
    },
  },
  {
    id: 'apricot-glow', name: 'Apricot Glow', mode: 'light', partner: 'chestnut-gold',
    character: 'A warm frame from peach blush down to ripe mango gold, with a toasted caramel accent.',
    pairing: 'The caramel accent (hue 60) is the mango gold taken deep enough to carry text; the cream pages (hue 75) keep the warmth.',
    sidebarWhy: 'Warm pastels turn muddy through vibrancy over dark wallpapers.',
    accent: [0.5, 0.12, 55], neutral: [75, 0.014], ink: [50, 0.04],
    sidebar: {
      material: 'gradient',
      gradient: gradient(170, [[ok(0.915, 0.05, 50), 0], [ok(0.87, 0.11, 68), 0.5], [ok(0.83, 0.16, 82), 1]],
        { color: [0.98, 0.04, 70, 0.5], at: '100% 100%', size: '60% 40%' }),
      fg: ok(0.26, 0.045, 50), muted: ok(0.39, 0.06, 50),
      hover: ok(0.3, 0.05, 50, 0.07), active: ok(1, 0, 0, 0.6), activeFg: ok(0.22, 0.05, 50),
      focus: ok(0.45, 0.12, 55), badgeBg: ok(0.47, 0.19, 25),
    },
  },
  {
    id: 'meadow-sky', name: 'Meadow Sky', mode: 'light', partner: 'amber-canopy',
    character: 'A fresh frame from spring mint up into a clear periwinkle sky, with a cornflower blue accent.',
    pairing: 'The cornflower accent (hue 268) is the periwinkle end made deep; the pages keep a cool green-grey (hue 200) between the two ends.',
    sidebarWhy: 'The mint-to-periwinkle drift is the skin, and vibrancy would wash it towards the wallpaper.',
    accent: [0.5, 0.16, 268], neutral: [200, 0.008], ink: [250, 0.03],
    sidebar: {
      material: 'gradient',
      gradient: gradient(165, [[ok(0.91, 0.1, 150), 0], [ok(0.87, 0.07, 210), 0.5], [ok(0.81, 0.11, 272), 1]],
        { color: [0.97, 0.04, 140, 0.5], at: '0% 0%', size: '60% 40%' }),
      fg: ok(0.25, 0.04, 255), muted: ok(0.39, 0.05, 250),
      hover: ok(0.28, 0.03, 250, 0.07), active: ok(1, 0, 0, 0.6), activeFg: ok(0.21, 0.05, 260),
      focus: ok(0.45, 0.16, 268), badgeBg: ok(0.47, 0.19, 25),
    },
  },
  {
    id: 'almond-rose', name: 'Almond Rose', mode: 'light', partner: 'olive-grove',
    character: 'A cosy frame from toasted almond beige into dusty rose, with a rosewood accent.',
    pairing: 'Low-chroma stops keep the frame calm; the rosewood accent (hue 5) is the dusty rose end deepened, and the pages keep a warm beige cast (hue 60).',
    sidebarWhy: 'The muted beige and rose need an opaque ground; through vibrancy they would turn grey.',
    accent: [0.48, 0.13, 5], neutral: [60, 0.012], ink: [30, 0.035],
    sidebar: {
      material: 'gradient',
      gradient: gradient(165, [[ok(0.88, 0.035, 78), 0], [ok(0.84, 0.035, 50), 0.5], [ok(0.79, 0.055, 5), 1]],
        { color: [0.96, 0.03, 80, 0.5], at: '0% 0%', size: '60% 40%' }),
      fg: ok(0.25, 0.035, 30), muted: ok(0.38, 0.045, 25),
      hover: ok(0.28, 0.03, 30, 0.07), active: ok(1, 0, 0, 0.6), activeFg: ok(0.21, 0.04, 20),
      focus: ok(0.44, 0.13, 5), badgeBg: ok(0.47, 0.19, 25),
    },
  },
  {
    id: 'sky-blush', name: 'Sky Blush', mode: 'light', partner: 'indigo-slate',
    character: 'A playful frame from cotton-candy pink through soft lilac to a vivid sky blue, with a deep sky accent.',
    pairing: 'The pink and the sky blue meet in lilac on the way; the accent (hue 240) is the sky end deepened, and the cool pages (hue 240) sit with it.',
    sidebarWhy: 'A bright two-colour sweep only stays bright on its own opaque ground.',
    accent: [0.5, 0.14, 240], neutral: [240, 0.008], ink: [255, 0.035],
    sidebar: {
      material: 'gradient',
      gradient: gradient(160, [[ok(0.87, 0.09, 355), 0], [ok(0.84, 0.075, 295), 0.45], [ok(0.8, 0.13, 225), 1]],
        { color: [0.97, 0.03, 350, 0.5], at: '0% 0%', size: '60% 40%' }),
      fg: ok(0.24, 0.04, 260), muted: ok(0.37, 0.05, 255),
      hover: ok(0.28, 0.03, 255, 0.07), active: ok(1, 0, 0, 0.6), activeFg: ok(0.21, 0.05, 255),
      focus: ok(0.44, 0.14, 240), badgeBg: ok(0.47, 0.19, 25),
    },
  },
  {
    id: 'lagoon-iris', name: 'Lagoon Iris', mode: 'light', partner: 'emerald-tide',
    character: 'A cool frame from icy aqua mint into soft lavender orchid, like a shallow lagoon at dusk, with an iris violet accent.',
    pairing: 'The iris accent (hue 305) is the orchid end deepened; the pages keep a faint aqua cast (hue 200) from the other end.',
    sidebarWhy: 'Aqua and orchid would both fade towards grey under a material.',
    accent: [0.5, 0.16, 305], neutral: [200, 0.008], ink: [290, 0.03],
    sidebar: {
      material: 'gradient',
      gradient: gradient(165, [[ok(0.915, 0.07, 195), 0], [ok(0.87, 0.07, 262), 0.5], [ok(0.83, 0.12, 318), 1]],
        { color: [0.98, 0.03, 180, 0.5], at: '0% 0%', size: '60% 40%' }),
      fg: ok(0.25, 0.04, 290), muted: ok(0.39, 0.05, 285),
      hover: ok(0.28, 0.03, 290, 0.07), active: ok(1, 0, 0, 0.6), activeFg: ok(0.21, 0.05, 295),
      focus: ok(0.45, 0.16, 305), badgeBg: ok(0.47, 0.19, 25),
    },
  },
  {
    id: 'coral-silk', name: 'Coral Silk', mode: 'light', partner: 'chestnut-gold',
    character: 'A glowing frame from warm cream peach into bright coral pink, with a deep lagoon teal accent.',
    pairing: 'Teal (hue 200) is the complement of the coral end, so the accent stands apart from the warm frame and from the red of the badges.',
    sidebarWhy: 'The glow of the coral end depends on a fixed ground; vibrancy would dull it.',
    accent: [0.5, 0.1, 200], neutral: [60, 0.012], ink: [30, 0.035],
    sidebar: {
      material: 'gradient',
      gradient: gradient(170, [[ok(0.94, 0.035, 75), 0], [ok(0.86, 0.085, 45), 0.5], [ok(0.78, 0.135, 22), 1]],
        { color: [0.99, 0.02, 85, 0.6], at: '0% 0%', size: '60% 40%' }),
      fg: ok(0.25, 0.04, 30), muted: ok(0.37, 0.055, 30),
      hover: ok(0.28, 0.04, 30, 0.07), active: ok(1, 0, 0, 0.6), activeFg: ok(0.21, 0.05, 25),
      focus: ok(0.42, 0.09, 200), badgeBg: ok(0.42, 0.1, 200), badgeFg: ok(0.99, 0.005, 200),
    },
  },
  // ============================ DARK =============================
  {
    id: 'indigo-slate', name: 'Indigo Slate', mode: 'dark', partner: 'sky-blush',
    character: 'A frame from slate charcoal deepening into royal indigo, like a city sky after dusk, with a warm amber accent.',
    pairing: 'Amber (hue 75) is the complement of the indigo end, as street lights against the night; the content greys keep a faint blue cast (hue 265).',
    sidebarWhy: 'The slate-to-indigo depth would flatten to grey through the dark material.',
    accent: [0.82, 0.13, 75], neutral: [265, 0.012], ink: [265, 0.012],
    sidebar: {
      material: 'gradient',
      gradient: gradient(165, [[ok(0.29, 0.015, 250), 0], [ok(0.27, 0.09, 268), 0.5], [ok(0.25, 0.15, 272), 1]],
        { color: [0.42, 0.04, 250, 0.3], at: '0% 0%', size: '60% 40%' }),
      fg: ok(0.95, 0.012, 265), muted: ok(0.8, 0.035, 265),
      hover: ok(1, 0, 0, 0.07), active: ok(0.82, 0.13, 75, 0.2), activeFg: ok(0.98, 0.015, 75),
      focus: ok(0.84, 0.13, 75),
    },
    override: { 'accent.fg': ok(0.22, 0.04, 60) },
  },
  {
    id: 'emerald-tide', name: 'Emerald Tide', mode: 'dark', partner: 'lagoon-iris',
    character: 'A frame from emerald teal sinking into deep petrol, like light through a kelp bed, with a bright sea-mint accent.',
    pairing: 'The sea-mint accent (hue 165) is the emerald top at full light; the content greys keep a cool petrol cast (hue 210).',
    sidebarWhy: 'The emerald-to-petrol fall is the skin and needs a fixed ground.',
    accent: [0.82, 0.14, 155], neutral: [200, 0.014], ink: [180, 0.012],
    sidebar: {
      material: 'gradient',
      gradient: gradient(170, [[ok(0.4, 0.1, 162), 0], [ok(0.31, 0.07, 185), 0.5], [ok(0.24, 0.05, 205), 1]],
        { color: [0.48, 0.1, 160, 0.3], at: '0% 0%', size: '60% 40%' }),
      fg: ok(0.96, 0.015, 180), muted: ok(0.85, 0.035, 180),
      hover: ok(1, 0, 0, 0.07), active: ok(0.82, 0.14, 155, 0.2), activeFg: ok(0.98, 0.02, 160),
      focus: ok(0.84, 0.14, 155), badgeBg: ok(0.86, 0.13, 85), badgeFg: ok(0.24, 0.05, 60),
    },
  },
  {
    id: 'olive-grove', name: 'Olive Grove', mode: 'dark', partner: 'almond-rose',
    character: 'An earthy frame from moss olive down to deep espresso, with a sage leaf accent.',
    pairing: 'The sage accent (hue 125) is the moss top made bright; the content greys keep a warm earth cast (hue 70).',
    sidebarWhy: 'Moss and espresso are close in lightness, so only an opaque frame keeps the shift of hue visible.',
    accent: [0.82, 0.12, 125], neutral: [70, 0.01], ink: [90, 0.012],
    sidebar: {
      material: 'gradient',
      gradient: gradient(170, [[ok(0.36, 0.07, 122), 0], [ok(0.3, 0.05, 88), 0.5], [ok(0.25, 0.035, 55), 1]],
        { color: [0.5, 0.09, 120, 0.25], at: '0% 0%', size: '60% 40%' }),
      fg: ok(0.95, 0.015, 95), muted: ok(0.82, 0.04, 95),
      hover: ok(1, 0, 0, 0.07), active: ok(0.82, 0.12, 125, 0.2), activeFg: ok(0.98, 0.02, 110),
      focus: ok(0.84, 0.12, 125), badgeBg: ok(0.86, 0.13, 85), badgeFg: ok(0.24, 0.05, 60),
    },
  },
  {
    id: 'amber-canopy', name: 'Amber Canopy', mode: 'dark', partner: 'meadow-sky',
    character: 'A frame from golden citrus amber falling into deep emerald forest, like sun through a canopy, with a bright gold accent.',
    pairing: 'The gold accent (hue 90) is the amber top at full light; the content greys keep a faint green cast (hue 150) from the canopy below.',
    sidebarWhy: 'The sunlit amber needs a fixed dark ground to read as light.',
    accent: [0.84, 0.13, 90], neutral: [150, 0.012], ink: [120, 0.012],
    sidebar: {
      material: 'gradient',
      gradient: gradient(170, [[ok(0.46, 0.11, 85), 0], [ok(0.35, 0.085, 135), 0.55], [ok(0.27, 0.07, 155), 1]],
        { color: [0.54, 0.12, 85, 0.3], at: '0% 0%', size: '60% 40%' }),
      fg: ok(0.97, 0.015, 95), muted: ok(0.91, 0.035, 95),
      hover: ok(1, 0, 0, 0.07), active: ok(0, 0, 0, 0.22), activeFg: ok(0.99, 0.015, 95),
      focus: ok(0.9, 0.12, 95), badgeBg: ok(0.95, 0.04, 95), badgeFg: ok(0.25, 0.06, 150),
    },
    override: { 'accent.fg': ok(0.22, 0.04, 80) },
  },
  {
    id: 'chestnut-gold', name: 'Chestnut Gold', mode: 'dark', partner: 'apricot-glow',
    character: 'A warm frame from cinnamon chestnut rising into golden olive ochre, with a copper accent.',
    pairing: 'The copper accent (hue 55) sits between the chestnut and ochre stops; the content greys keep a warm brown cast (hue 50).',
    sidebarWhy: 'Spice browns turn flat and grey under a material; the warm glow needs a fixed ground.',
    accent: [0.8, 0.12, 55], neutral: [50, 0.012], ink: [70, 0.012],
    sidebar: {
      material: 'gradient',
      gradient: gradient(170, [[ok(0.33, 0.08, 40), 0], [ok(0.37, 0.08, 65), 0.5], [ok(0.43, 0.09, 92), 1]],
        { color: [0.52, 0.1, 85, 0.3], at: '100% 100%', size: '60% 40%' }),
      fg: ok(0.97, 0.012, 80), muted: ok(0.89, 0.035, 75),
      hover: ok(1, 0, 0, 0.07), active: ok(0, 0, 0, 0.22), activeFg: ok(0.99, 0.015, 80),
      focus: ok(0.88, 0.1, 80), badgeBg: ok(0.95, 0.04, 85), badgeFg: ok(0.26, 0.06, 45),
    },
  },
];
