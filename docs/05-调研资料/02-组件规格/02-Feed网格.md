# FeedGrid Specification

## Overview

- Target: `frontend/apps/web/app/page.tsx`
- Interaction model: category click + IntersectionObserver infinite reveal

## Grid

- CSS masonry columns; 2/3/3/4/5 columns at the documented breakpoints.
- Gaps: mobile 12px horizontal / 6px vertical; desktop-wide 32px / 16px.
- Main gutters: 12px mobile, 24px medium, 32px wide.

## Card

- Cover preserves source aspect ratio; 12px radius mobile, 16px desktop.
- No outer border or persistent shadow; no category/hot badges over the image.
- Title: 14px, weight 500, 19.6px line height, max 2 lines.
- Metadata: 12px; avatar 20px; like uses Moment pink accent.
- Hover: restrained opacity/color transition only.

## States

- Initial/loading: masonry skeleton with the same aspect ratios.
- API success empty: enter a clearly labelled deterministic cold-start popular feed.
- API failure: clear offline banner + deterministic mock cards.
