import { useState } from 'react';
import { ExternalLink } from 'lucide-react';

/** A macOS application icon served by the host (`GET /api/apps/icon?name=`).
 *  Where the host has none (404: an icon in an asset catalog, or no macOS), the
 *  sign for "opens in another app", in the colour of what is around it. */
export function AppIcon({ name, size = 16 }: { name: string; size?: number }) {
  // Which one: with another name the place may have an icon again.
  const [missing, setMissing] = useState<string | null>(null);
  if (missing === name || !name) return <ExternalLink className="app-icon" size={size} aria-hidden />;
  return (
    <img
      className="app-icon"
      style={{ width: size, height: size }}
      src={`/api/apps/icon?name=${encodeURIComponent(name)}`}
      alt=""
      onError={() => setMissing(name)}
    />
  );
}
