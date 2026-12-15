<!-- ghosty-dev:agents -->

**Instalar y actualizar:** `npm install -g github:blissito/ghosty-dev` la primera vez y `ghosty-dev update` después (`npm i -g ghosty-dev@latest` da 404). `ghosty-dev doctor` avisa si hay una nueva.

## Bitácora (ghosty-dev)

Este repo usa **ghosty-dev**: issues con etiqueta `ghosty-dev:*`, se cierran con evidencia. No uses listas TODO en markdown.

**El flujo en 5 renglones** (relee esto al retomar o tras compactar):

1. `ghosty-dev next` — el siguiente paso exacto (empieza aquí siempre, también tras compactar). Fábrica en pausa: `next`, `claim` y `asks` salen **6** («Fábrica en pausa hasta las 8:00») y `wait` corta igual. No tomes trabajo nuevo: termina el paso, súbelo y detente. Sólo la persona reanuda (`/c/dev` o `ghosty-dev factory resume`).
2. Trabajo nuevo: `ghosty-dev claim <n>`. Ya existe (PR o rama): `ghosty-dev claim --pr <m> --issue <n>`.
3. Push → `ghosty-dev preview --wait --json` → prueba la app; si falla: `ghosty-dev box logs` / `box exec -- <cmd>` → arregla → push.
4. CI verde → `ghosty-dev review <n> --pr <m>` en otra sesión, 0 hallazgos abiertos. Tú no te calificas.
5. `ghosty-dev evidence <n> --pr <m> --file evidencia.md` → la persona decide el merge; si te lo pide: `ghosty-dev merge <m>` con todos los checks en verde. Nunca `gh pr merge`. Nunca `gh issue comment` a mano.

Trabaja sólo en el worktree del claim (`../<repo>-<n>`). Espera el CI con `ghosty-dev wait <n> --watch` (tope 5 min), no con `sleep`. La liga de la vista previa no va en la evidencia, el issue ni el PR.

Login en previews, OAuth, API de partner, criterios, `tell` y referencias entre repos: léelos en la skill `ghosty-dev`, archivo `references/recipes.md`, cuando el pendiente los necesite. `ghosty-dev init --force` vuelve a pegar el manual largo en este archivo.

<!-- /ghosty-dev:agents -->
