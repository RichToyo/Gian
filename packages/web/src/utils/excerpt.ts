import { projectSearchText } from '@gian/shared';

/** A message's words on one line, without their formatting, cut at `max`. */
export const plainExcerpt = (text: string, max = 48): string => {
  const clean = projectSearchText(text).replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
};
