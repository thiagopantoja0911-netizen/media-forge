# MediaForge

Editor de vídeo **100% online**, no estilo CapCut, Premiere e After Effects. Tudo renderiza no próprio servidor (Hostinger, Node 22 + ffmpeg empacotado), sem worker Windows e sem Chrome.

- **Editor:** `/cortes`. Exige login no painel `/dashboard`.
- **Conector:** `unificmedia.salevo.site` (Unik), com OAuth 2.1 e MCP em `/mcp`.
- **Deploy:** cada push na `main` publica sozinho na Hostinger (`build_script: media-tools:install`, `entry: unific-media-entry.mjs`).

## O que o editor faz

| Área | Recursos |
| --- | --- |
| Cortes | Clipes com entrada e saída, dividir (S), reordenar arrastando, velocidade de 0,25× a 4×, volume por clipe, imagens como clipe |
| Câmera | Keyframes de zoom, pan e giro com suavização; presets (zoom in, zoom out, punch-in, pan, giro); tremida; motion blur. Giro sem cantos pretos |
| Cor | 7 filtros (vivo, quente, frio, P&B, vintage, cinema, desbotado); brilho, contraste e saturação |
| Transições | Corte seco, passagem pelo preto, passagem pelo branco, flash |
| Texto | 6 fontes OFL; cor, contorno, sombra, caixa, glow; entrada e saída (fade, slides, pop, máquina de escrever); keyframes de posição, escala, rotação e opacidade; arrastar na prévia |
| Legendas | Automáticas (Whisper no servidor), palavra por palavra, em 4 estilos: destaque, pop, uma palavra por vez, karaokê. Texto editável sem perder o tempo |
| Imagens e stickers | Sobreposição com largura, opacidade, animações e keyframes |
| Áudio | Faixas de música, SFX e voz com início, trecho, volume e fade; 16 SFX sintetizados (biblioteca) |
| Ritmo | Detecção de BPM e batidas; ímã nas batidas; cortar os clipes na batida |
| Estilos | 6 presets de um clique (Viral amarelo, Neon, Spotify, Clean, Motivacional P&B, Receita quente) |
| Saída | MP4 H.264 + AAC em 9:16, 4:5, 1:1 ou 16:9, a 24/25/30/60 fps, com QA automático e link assinado |

Detalhes técnicos: [docs/CORTES_ONLINE.md](docs/CORTES_ONLINE.md). Arquitetura: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Outras partes

- **Frame Lab** (`/frame-lab` e ferramentas `frame_lab_*`): análise de vídeos de referência quadro a quadro (cortes, movimento, curvas) e comparação.
- **Direção criativa** (`plan_video_from_brief`): conceitos, ganchos e storyboard a partir de um briefing. Só planeja, não renderiza.
- **Unific Browser/Desktop** (`browser/`): controle do Chrome e do computador do usuário pelo mesmo conector.

## Rodar localmente

```bash
npm install
npm run media-tools:install
MEDIAFORGE_SETUP_TOKEN=troque-isto npm start   # http://127.0.0.1:8787/dashboard
npm test
```

Variáveis úteis:
- `MEDIAFORGE_DATA_DIR`
- `CUT_FFMPEG_THREADS` (padrão 1, por causa do limite de threads da hospedagem)
- `CUT_X264_PRESET`
- `CUT_WHISPER_MODEL` (`tiny`, `base` ou `small`; padrão `base`)
- `CUT_KEEP_RENDERS`
