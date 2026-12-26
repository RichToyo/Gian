/**
 * The colour palette behind the Slack themes (v0.8.5): 20 colour families of
 * 12 steps each, once for light mode and once for dark mode. The values are
 * measured (computed colours read from the reference app), so they are data,
 * not a design choice: never adjust one for taste or contrast.
 */

export const SLACK_FAMILIES = [
  'gray', 'tomato', 'paprika', 'tangerine', 'campfire', 'honeycomb', 'sunflower',
  'grass', 'cilantro', 'mojito', 'jade', 'aquarium', 'lagoon', 'ocean',
  'indigo', 'aubergine', 'sangria', 'flamingo', 'rose', 'horchata',
] as const;
export type SlackFamily = (typeof SLACK_FAMILIES)[number];

export const SLACK_STEPS = [0, 5, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100] as const;
export type SlackStep = (typeof SLACK_STEPS)[number];

export type SlackPaletteMode = 'light' | 'dark';

/** Red, green and blue (0-255) and alpha (0-1). */
export type SlackColor = readonly [red: number, green: number, blue: number, alpha: number];

/** Per family: the hex colours of steps 0, 5, 10, 20 … 100. */
export const SLACK_PALETTE: Record<SlackPaletteMode, Record<SlackFamily, string>> = {
  light: {
    gray: 'f8f8f8 eaeaea d7d7da cbcccf b5b5ba 9a9a9f 7c7a7f 5e5d60 454447 333133 262426 1d1c1d',
    tomato: 'ffebeb ffd6d5 ffc2be fe9c92 f77c69 ed6246 de4e2b c73c1c ad2e12 92220c 781a09 611307',
    paprika: 'fff0eb fbdfd5 f4c9b9 e8a991 de8969 dc724b d65d30 cc4b1b bb3c0c a23004 842500 611b00',
    tangerine: 'ffede5 ffe3d6 fed4be fbb895 f89b6c f28045 e96825 dc540c c84600 ac3d00 8b3200 662500',
    campfire: 'fff2e0 fde2be fbcc91 f6b465 ed9027 de7a0d cf6c02 bc6000 a35200 864300 683400 4d2600',
    honeycomb: 'fcf2d9 fde3aa ffd57e f4c360 ecb22e e19b06 d38d00 c07f00 a86e00 8e5b00 734900 593900',
    sunflower: 'fffae0 fff4b8 ffec81 ffd738 ffc600 f1b900 dea900 c79600 aa8000 8b6800 6b5000 4d3900',
    grass: 'f4ffdb e5f5b8 d2eb8c b4d758 9bc339 85af26 729c1a 608813 50740e 40600a 324c08 243806',
    cilantro: 'f0ffe9 d7f5c8 c0ecaa 94d874 6fc54a 50b12a 379e15 228b07 137700 0b6400 045100 003d00',
    mojito: 'e9ffec d0f6d7 b8eec2 87dc9b 60ca7e 43b868 2fa659 22954d 1a8343 1a713c 185f34 004522',
    jade: 'e3fff3 c3f6e0 a5edce 74dbaf 4cc894 2eb67d 20a271 178f65 007a5a 0e674d 0c5340 0a4032',
    aquarium: 'e3ffff c5f6f7 a9edef 78d7dd 53bfc9 37a8b6 2392a2 167d8e 0d6a7b 085867 054753 033640',
    lagoon: 'e3f8ff c1f0fe 9fe8fd 67d7f8 36c5f0 1cb6eb 0e9dd3 0487be 0071a4 0b527b 1c405f 0d2e45',
    ocean: 'e6f5fe c2e6fd 9ed6fa 73bdf3 54a9ea 3b97dd 2985cd 1b74b9 1264a3 0b4c8c 093a73 122a59',
    indigo: 'f0f3fc dce3fa c8d4f8 a0b3f3 7d95eb 5f7be1 4864d2 3651c0 2840a9 1e328f 112377 091861',
    aubergine: 'f9edff f6e4ff f4daff eabdfb df9ff4 d389e7 c474d3 a350af 83388a 611f69 4a154b 39063a',
    sangria: 'fff0f6 fae1ec f6d2e2 edb4ce e296b9 d378a3 c05b8c b4497e 943364 7c2852 5e1237 4d0025',
    flamingo: 'ffe8ef ffd6e4 ffc4d9 ffa3c2 ff81aa fa5f90 ef3e75 e01e5a c01343 9e0b2e 7b041c 59000f',
    rose: 'ffe8ea ffdde0 ffd1d6 ffb6bd fa9da6 fa7c86 f2606a d9454d bb2c33 921d21 790a0d 590001',
    horchata: 'f4ede4 ecdecc e3ceb5 d1b18b bf9668 ae7f4d 9c6c39 8a5b2a 784c1f 663f18 543312 42280d',
  },
  dark: {
    gray: '101214 1a1d21 212428 323538 414549 5a5e63 797c81 9a9b9e b9babd d1d2d3 e0e0e0 f8f8f8',
    tomato: '350803 5a1005 6e1507 821d0b a22b14 b5381e d05038 d86555 df847c e7a7a2 efc2c0 f7e0e0',
    paprika: '380d00 571500 731d02 8d2707 a63713 ae4422 c15e3c d07658 d2927c ddad9e ebcac0 f7e5e0',
    tangerine: '381000 5c1d00 7a2500 982e00 b43e08 bf4d1a d56a37 da8056 e4a07f e7b9a1 f0d0c1 f7e3da',
    campfire: '321600 4b2200 612c00 7b3a00 954700 a45001 bf650a cc771f dc9d56 e1b27b ebcfab f6e8d5',
    honeycomb: '361e00 4d2c00 693f00 7c4c00 9b6100 aa6c00 c48305 cd9625 dcac52 e6bc6b edd199 f4e9ce',
    sunflower: '2f1e00 4c3400 674800 7e5800 a07300 b38200 d29c00 dea700 e6be30 e6d16e eee1a6 f7f0d5',
    grass: '152203 213405 2a4206 355009 47680d 557712 6e941f 80a52e 9dbe4b b7cf77 d1e2a6 eaf5d0',
    cilantro: '102310 123111 164012 0f5005 1d670b 2b7616 45922a 5da442 81bc69 a5cf94 c3e1b7 e5f4de',
    mojito: '00240f 0a3319 0d401f 105d2c 187439 218242 369d56 4dad68 73c487 9cd4a9 bbe4c4 ddf6e2',
    jade: '05241b 063225 083f2e 00553d 106f4d 177e56 259b69 3daa7c 63c29a 8dd2b5 b0e4ce d8f5e9',
    aquarium: '011c23 03313a 053c48 084956 0f5f6e 196f7e 2c8e9b 43a1ab 66bec4 90d1d4 b2e3e4 d8f5f5',
    lagoon: '001a2d 002f4b 003d61 004d76 036696 0a77a7 1699ca 2ba5ce 58bdde 87cce3 aeddec d8eef6',
    ocean: '081536 062755 073368 0b4379 135795 1e64a5 307ec0 448dcc 63a5db 88bbe2 b0d3ed dbebf6',
    indigo: '040b3d 0a165a 12206c 19297f 263b9c 3349ab 4d65c5 657ace 899bdc abb7e1 c7ceeb e4e8f4',
    aubergine: '200221 300c31 431349 5f2565 7d3986 9652a2 b26ec3 bc80ce cfa1de d8bae1 e3ceeb efe1f5',
    sangria: '320015 440b24 591836 6b1f42 8e335e 984068 b66087 c27899 d499b4 dcb2c5 e9cad8 f6e4eb',
    flamingo: '300005 53020f 6b0518 8e0b2a b41541 d3305d d94c75 de678a e68ba7 e6a7ba eec1cf f7dce4',
    rose: '300000 520507 6c1114 8a1a1f af3036 c3434a d9636b d97e85 e69ba1 e6b2b6 eec7ca f7dcde',
    horchata: '2a1707 38200a 482a0f 543213 6b441e 795129 946a3e a37d54 ba9b77 cab49b dbcbb9 ebe3d9',
  },
};

/** `#rrggbb` as a colour. */
export function slackHex(hex: string, alpha = 1): SlackColor {
  const value = parseInt(hex.replace('#', ''), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255, alpha];
}

/** One palette colour. */
export function slackColor(mode: SlackPaletteMode, family: SlackFamily, step: SlackStep, alpha = 1): SlackColor {
  return slackHex(SLACK_PALETTE[mode][family].split(' ')[SLACK_STEPS.indexOf(step)]!, alpha);
}
