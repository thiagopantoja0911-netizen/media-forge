# Arquitetura

```
unific-media-entry.mjs
├── browser/                 conector Unific (OAuth, controle do Chrome e do desktop, relay MCP)
└── src/server.mjs           MediaForge
    ├── /cortes, /api/cut/*  src/cut/
    │   ├── cut-store.mjs        mídias, projetos e renders (JSON em disco), validação
    │   ├── cut-render.mjs       fila de render: segmentos → concat → mixagem e camadas
    │   ├── cut-overlays.mjs     texto, legenda e glow em ASS (libass); imagens via overlay
    │   ├── cut-keyframes.mjs    estados, interpolação e expressões ffmpeg por partes
    │   ├── cut-captions.mjs     Whisper + Silero VAD (sherpa-onnx) para legendas
    │   ├── cut-beats.mjs        BPM e batidas
    │   ├── cut-sfx.mjs          biblioteca de efeitos sonoros sintetizados
    │   ├── cut-http.mjs         rotas, uploads em blocos, Range, links assinados
    │   └── cut-mcp.mjs          ferramentas cut_*
    ├── /frame-lab           análise de referências (sem render)
    ├── /mcp                 MCP (plan_video_from_brief, frame_lab_*, cut_*)
    ├── /oauth/*             OAuth 2.1 + PKCE
    └── /, /dashboard        painel de administração
```

## Render

1. **Segmentos.** Cada clipe vira um segmento `.mkv`, com número exato de quadros. Nesta etapa entram enquadramento, câmera (zoom, pan e giro), tremida, motion blur, filtro de cor e transições.
2. **Junção.** Os segmentos são juntados com concat demuxer, em cópia de stream.
3. **Final.** O áudio dos clipes é mixado com as faixas de música, SFX e voz. As imagens entram via `overlay` e os textos e legendas via `ass`; o vídeo só é recodificado quando há camadas. QA automático no fim.

Todo ffmpeg roda com uma thread por etapa, porque o limite de threads da conta (CloudLinux LVE) derruba o libx264.

## Legendas

1. A fala da timeline (som dos clipes e faixas de voz) é mixada em 16 kHz mono.
2. O Silero VAD separa as frases.
3. O Whisper (int8, uma thread) transcreve cada frase.
4. As palavras são distribuídas dentro do trecho de cada frase pelo número de caracteres.

Os modelos são baixados do GitHub do sherpa-onnx no primeiro uso, para `MEDIAFORGE_DATA_DIR/cut/models`.
