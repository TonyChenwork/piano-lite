import type { JianpuInfo } from '../core/notes';

export interface JianpuRenderOptions {
  /** 1 = eighth note single underline, 2 = sixteenth note double underline */
  beams?: 0 | 1 | 2;
  /** Show rhythmic augmentation dot to the right (e.g. 1.5 or 0.75 beats) */
  dotted?: boolean;
}

/**
 * Renders authentic Jianpu numeral HTML with centered octave dots above/below,
 * rhythmic beams (8th / 16th underlines), and optional augmentation dot.
 */
export function renderJianpuHTML(info: JianpuInfo, opts: JianpuRenderOptions | boolean = false): string {
  const options: JianpuRenderOptions =
    typeof opts === 'boolean' ? { beams: opts ? 1 : 0, dotted: false } : opts;
  const beams = options.beams ?? 0;

  const topDots =
    info.octaveOffset > 0
      ? `<span class="jp-dots top" aria-hidden="true">${'<span class="jp-dot">•</span>'.repeat(Math.min(2, info.octaveOffset))}</span>`
      : '<span class="jp-dots top" aria-hidden="true"></span>';

  const bottomDots =
    info.octaveOffset < 0
      ? `<span class="jp-dots bottom" aria-hidden="true">${'<span class="jp-dot">•</span>'.repeat(Math.min(2, -info.octaveOffset))}</span>`
      : '<span class="jp-dots bottom" aria-hidden="true"></span>';

  const sharp = info.sharp ? '<span class="jp-sharp">#</span>' : '';
  const augDot = options.dotted ? '<span class="jp-aug-dot">·</span>' : '';
  const beamHtml =
    beams === 2
      ? '<span class="jp-beam-1"></span><span class="jp-beam-2"></span>'
      : beams === 1
        ? '<span class="jp-beam-1"></span>'
        : '';

  return `<span class="jp">${topDots}<span class="jp-main">${sharp}<span>${info.degree}</span>${augDot}</span>${bottomDots}${beamHtml}</span>`;
}
