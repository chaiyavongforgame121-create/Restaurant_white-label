'use client';

import * as React from 'react';
import { useTranslations } from 'next-intl';
import { QRCodeCanvas, QRCodeSVG } from 'qrcode.react';
import { Download } from 'lucide-react';
import { Button, Sheet } from '@favornoms/ui';

/** Print resolution for the PNG: big enough for a poster, like the branch QR page's. */
const PNG_SIZE = 1024;

function download(href: string, name: string) {
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

/** One link's QR code, the approach of qr/_components/branch-qr.tsx in a right-hand sheet. */
export function LinkQrSheet({
  link,
  url,
  onClose,
}: {
  link: { code: string; label: string } | null;
  url: string;
  onClose: () => void;
}) {
  const t = useTranslations('marketing.links');
  const svgRef = React.useRef<SVGSVGElement>(null);
  const canvasRef = React.useRef<HTMLCanvasElement>(null);
  const title = link ? t('qrTitle', { name: link.label }) : '';

  const downloadPng = () => {
    if (canvasRef.current && link) download(canvasRef.current.toDataURL('image/png'), `qr-${link.code}.png`);
  };
  const downloadSvg = () => {
    if (!svgRef.current || !link) return;
    // A data URL, like the PNG: no object URL to revoke after the browser has read it.
    const svg = new XMLSerializer().serializeToString(svgRef.current);
    download(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`, `qr-${link.code}.svg`);
  };

  return (
    <Sheet open={!!link} onClose={onClose} side="right" title={title} ariaLabel={title}>
      {link && (
        <div className="flex flex-col items-center gap-4 px-5 pb-6 pt-2 text-center">
          <div className="rounded-2xl bg-white p-5 shadow-soft">
            <QRCodeSVG ref={svgRef} value={url} size={240} level="M" marginSize={2} />
          </div>
          <p className="w-full break-all rounded-xl bg-muted px-3 py-2 text-xs text-muted-foreground">{url}</p>
          <p className="text-sm text-muted-foreground">{t('qrHint')}</p>
          <div className="grid w-full gap-2 sm:grid-cols-2">
            <Button variant="gradient" fullWidth leftIcon={<Download className="h-4 w-4" />} onClick={downloadPng}>
              {t('downloadPng')}
            </Button>
            <Button variant="outline" fullWidth leftIcon={<Download className="h-4 w-4" />} onClick={downloadSvg}>
              {t('downloadSvg')}
            </Button>
          </div>
          {/* Off-screen print copy: a 240px canvas would download blurry. Hidden, still painted. */}
          <QRCodeCanvas ref={canvasRef} value={url} size={PNG_SIZE} level="M" marginSize={2} className="hidden" aria-hidden />
        </div>
      )}
    </Sheet>
  );
}
