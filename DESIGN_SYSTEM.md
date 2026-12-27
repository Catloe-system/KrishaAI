# Krisha design system

## Current implementation

- Preserve the existing Krisha identity and VRM avatar. The renderer lives in `src/components/KrixAvatar3D.tsx`.
- The UI uses the locally hosted Manrope font with system sans-serif fallbacks. Theme definitions live in `src/index.css`.
- Existing interfaces use dark surfaces, light text and restrained blue accents. Use readable labels and visible focus states for interactive controls.
- The `krisha-cursor` class is opt-in. Reduced-motion preferences suppress the fluid glow animation.
- The transparent desktop overlay is implemented in `windows/krisha-chibi.ps1`. Cross-application appearance and focus behavior require live Windows verification.

## Direction for new work

Use contextual surfaces for conversation, knowledge, execution, mission and settings. Show only information relevant to the current activity. Use ice white and graphite as the base, cyan for emphasis, amber for warnings and green for verified success. Reserve red for the existing optical identity where appropriate.

Tie motion to real state transitions. Keep resting states still, support reduced motion and allow immediate dismissal. Any future sound must use original or properly licensed assets, respect quiet modes and remain independent of speech volume.

These are design guidelines for future changes. Visual acceptance and audio measurements remain pending.
