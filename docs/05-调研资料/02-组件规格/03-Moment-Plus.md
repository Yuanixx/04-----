# Moment Plus Backdrop Specification

## Overview

- Target: `frontend/apps/web/app/moment-plus.tsx`
- Reference sources: local MotionSites entries `nex-max-upgrade` and `global-cta-footer`
- Interaction model: passive ambient backdrop plus explicit account CTA
- Adaptation: the visual pricing language is retained, while the offer is an honest Moment Plus preview rather than a working payment flow.

## Backdrop

- Self-contained CSS gradient texture; no image, video, or third-party media asset is shipped.
- A single slow drift animation (`moment-plus-drift`, 26s, ease-in-out, infinite) moves an oversized blurred layer.
- `animation-play-state` is `running` only while the section is near the viewport, the page is visible, and reduced motion is off; otherwise it is `paused`.
- Reduced motion removes the animation entirely through the `prefers-reduced-motion` media query.
- The backdrop stays an absolute layer inside the section so it cannot leak across routes or cover adjacent content.

## Layout

- Full-width warm-light band, minimum 720px; the backdrop is a low-opacity texture instead of a black full-section background.
- Content width: 760px. Heading and offer copy are centered.
- Two repeated light plan cards; 20px gap desktop, 12px mobile.
- Surfaces use white/indigo-tinted fills, restrained borders, 10px blur, and 8px radius.

## Content And Controls

- Free plan documents current discovery/search capabilities.
- Plus plan is labelled preview and links to registration for an internal trial; it does not claim payment succeeded.
- All list rows use Lucide `Check`; CTA uses `ArrowRight`.
- Backdrop animation is decorative only: the warm-light section and all copy/actions stay available when animation is disabled.

## Responsive Behavior

- 390px: one-column plans and safe-area-aware vertical padding.
- 768px and above: two equal columns.
- Text and actions wrap without horizontal overflow at all target widths.
