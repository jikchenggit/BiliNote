# BiliNote Design System

## Overview

BiliNote is a desktop-first web application for turning video lectures (Bilibili, YouTube, etc.) into structured Markdown notes, with an LLM-powered Wiki knowledge base, AI chat, PDF viewing, and comment analysis. The UI is built with React 19 + Tailwind CSS v4 + shadcn/ui (new-york, neutral base) + antd 5.

This design system captures the current visual language of BiliNote so Stitch can generate and refine screens that match the product's established identity.

## Brand

- **Product**: BiliNote — a video-to-notes learning tool
- **Tone**: Clean, calm, focused, professional, tool-like (productivity SaaS), minimal chrome so content is the hero
- **Feel**: Light, airy, neutral surfaces with a confident blue accent; not playful, not flashy

## Color Palette

### Light Mode

| Role | Value |
| --- | --- |
| Primary | `#3C77FB` (blue) |
| Primary Light | `#E0EEFF` |
| Primary Foreground | `oklch(0.985 0 0)` (near-white) |
| Ring / Focus | `#096DD9` |
| Background | `oklch(1 0 0)` (white) |
| Foreground | `oklch(0.145 0 0)` (near-black) |
| Card / Popover | `oklch(1 0 0)` (white) |
| Secondary / Muted / Accent | `oklch(0.97 0 0)` (near-white gray) |
| Muted Foreground | `oklch(0.556 0 0)` (mid gray) |
| Border | neutral-200 (`oklch(0.922 0 0)`) |
| Input | `oklch(0.922 0 0)` |
| Sidebar | `oklch(0.985 0 0)` |
| Destructive | `oklch(0.577 0.245 27.325)` (red) |

### Dark Mode

| Role | Value |
| --- | --- |
| Primary | `#3C77FB` (same blue, unchanged across themes) |
| Primary Light | `#E0EEFF` |
| Background | `oklch(0.145 0 0)` (near-black) |
| Foreground | `oklch(0.985 0 0)` (near-white) |
| Card / Popover | `oklch(0.205 0 0)` (dark gray) |
| Secondary / Muted / Accent | `oklch(0.269 0 0)` |
| Muted Foreground | `oklch(0.708 0 0)` |
| Border | `#E6F7FF` (light blue-tinted border) |
| Input | `oklch(1 0 0 / 15%)` (translucent) |
| Sidebar | `oklch(0.205 0 0)` |
| Ring | `oklch(0.556 0 0)` |

### Semantic / Status Colors

- **Success** — emerald / green
- **Warning** — amber
- **Danger / Destructive** — red
- **Info / Link** — sky / blue
- **Admin role accent** — violet
- **Learner role accent** — emerald
- **Chart palette** — warm orange, teal, indigo, yellow, brown (5 chart colors)

### Neutral Base

Neutral gray scale (shadcn `neutral` base color). Surfaces default to white/near-white in light mode and dark gray in dark mode; the blue primary is the only saturated brand color used broadly.

## Typography

- **System font stack** (Tailwind default): system-ui, -apple-system, "Segoe UI", Roboto, sans-serif
- **Scale**: conservative; body 13–14px in dense work surfaces (AI chat body is 13px), larger for headings
- **Weights**: 400 body, 500–600 for emphasis and headings
- **Monospace**: for code and Markdown code blocks (deep dark code background)

## Radius

- Base radius: `0.625rem` (10px)
- Derived: sm `-4px`, md `-2px`, lg `0`, xl `+4px`
- Soft, slightly rounded corners; not fully rounded pills for buttons

## Spacing & Layout

- Dense, content-first work surface
- Left narrow navigation rail + collapsible drawer (form / course-chapter tree) + main workspace
- Main workspace: left video player, right multi-tab panel (PDF / mind-map / wiki / chat / note / transcript / comments)
- Sidebar sections divided by subtle borders
- Generous padding in settings modals; compact padding in data-dense panels

## Elevation & Effects

- Subtle borders (neutral-200) over heavy shadows for card separation
- Light shadows on floating elements, modals, and dropdowns
- Focus ring in `#096DD9`
- Scrollbars styled thin (8px) with gray thumb

## Components

- **Buttons**: solid primary (blue) with near-white text; secondary/outline using neutral surfaces and borders; ghost for icon actions
- **Cards**: white (light) / dark gray (dark) with neutral border, soft radius
- **Inputs**: neutral-200 border, focus ring blue
- **Tabs**: underline or pill style, primary-colored active indicator
- **Badges**: role-colored (admin=violet, learner=emerald), status-colored for states
- **Dialogs/Modals**: centered overlay, white/dark card, radius lg
- **Toasts**: top-right, subtle

## Motion

- Subtle, quick transitions (hover, focus)
- Typewriter effect for AI chat streaming
- Step progress bar for note-generation pipeline
- No heavy or distracting animation in work surfaces

## Accessibility

- Sufficient contrast between foreground and muted colors
- Visible focus rings for keyboard navigation
- Text scales with system font settings
