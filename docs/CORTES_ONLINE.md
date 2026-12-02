# MediaForge Cortes: editor de cortes 100% online

## O que é

Editor de vídeo por cortes que roda inteiro no servidor da Hostinger. Não depende do worker Windows.

- **Editor:** `/cortes`. Exige a mesma sessão de administrador do `/dashboard`.
- **Render:** usa o `ffmpeg-static` empacotado (o mesmo binário do Frame Lab), dentro do processo Node.
- **MCP:** 12 ferramentas `cut_*`, publicadas no `/mcp` do MediaForge e no conector Unific (Browser MCP).

O motion pesado (HyperFrames, Remotion, 3D) continua precisando de Chrome e, por isso, do worker. O editor de cortes não usa Chrome.

## Recursos

- **Upload em blocos** de até 500 MB por arquivo (`CUT_UPLOAD_LIMIT_BYTES`).
  - Formatos: MP4, MOV, WEBM, MKV, MP3, M4A, WAV, OGG, FLAC, PNG, JPG e WEBP.
  - Ao fim do upload, o servidor confere o SHA-256, lê a mídia com ffprobe e gera uma miniatura (para áudio, a forma de onda).
- **Trilha de vídeo:**
  - clipes em sequência com entrada e saída;
  - dividir no playhead (`S`);
  - reordenar arrastando, aparar puxando as bordas;
  - velocidade de 0,25× a 4×;
  - volume do som original;
  - imagens com duração fixa.
- **Faixas de áudio** (música, SFX e voz): posição livre, trecho com entrada e saída, volume de 0 a 200% e fade in/out. O ímã encaixa nos cortes e no playhead.
- **Formatos:** 9:16 (1080×1920), 4:5, 1:1 e 16:9, a 24, 25, 30 ou 60 fps. Enquadramento "preencher" (corta as bordas) ou "caber" (faixas pretas).
- **Prévia no navegador:** dois `<video>` em buffer duplo e áudio sincronizado. Não renderiza nada para mostrar a prévia.
- **Edição:**
  - desfazer e refazer;
  - salvamento automático com controle de revisão (o servidor recusa sobrescrever uma revisão mais nova);
  - atalhos: Espaço, S, Del, ←/→, Shift+setas, Ctrl+Z, Ctrl+D e Ctrl+S.

## Recursos estilo CapCut (fase 1)

- **Camadas de texto:**
  - 6 fontes livres (OFL) embarcadas em `cut-studio/fonts`: Anton, Bebas Neue, Poppins Bold, Poppins Black, Archivo Black e Pacifico;
  - cor, contorno, sombra, caixa de fundo, MAIÚSCULAS e alinhamento;
  - posição livre: dá para arrastar o texto na prévia;
  - animações de entrada e saída: fade, subir, descer, laterais, pop e máquina de escrever.
  - O render usa libass, porque o ffmpeg-static não tem drawtext. O `size` é a fração da altura em unidades de em, convertida para `\fs` pelo fator `k` de cada fonte, para que prévia e render tenham o mesmo tamanho.
- **Camadas de imagem** (PNG/JPG/WEBP): largura, opacidade, posição e animações fade, slide e pop.
- **Cor por clipe:** 7 filtros prontos (vivo, quente, frio, P&B, vintage, cinema, desbotado), mais brilho, contraste e saturação.
- **Transições de entrada** por clipe: passagem pelo preto, passagem pelo branco e flash, com duração de 0,05 a 1 s.
- **Biblioteca de SFX:** 16 efeitos sintetizados pelo próprio ffmpeg na primeira inicialização, sem licença de terceiros: whoosh, swipe, pop, clique, tick, ding, brilho, notificação, boom, impacto, riser, câmera, digitação e moeda. Aparecem na aba SFX e em `cut_list_media` com `library: true`.

## Recursos de movimento (fase 2)

- **Keyframes** em textos e imagens: posição, escala, rotação e opacidade, com suavização (suave, acelera, desacelera, linear).
  - No texto, cada trecho entre keyframes vira eventos ASS com `\move` e `\t`. Trechos suavizados são subdivididos em 6 partes.
  - Nas imagens, viram expressões ffmpeg por partes. Primeiro a imagem é rotacionada num tamanho fixo e só depois escalada, porque o `rotate` não aceita entrada com tamanho variável.
- **Câmera por clipe:** keyframes de zoom (≥ 1), pan e giro, com compensação automática de zoom no giro (sem cantos pretos). Também tem tremida de câmera na mão e motion blur (`tmix`).
- **Glow** em texto e legenda: cópia borrada (`\blur`) numa camada abaixo.
- **Legendas automáticas:** Whisper base int8 com Silero VAD (sherpa-onnx), rodando no servidor com uma thread. Estilos: destaque, pop, uma palavra por vez e karaokê. Os blocos têm até N palavras e quebram nas pausas.
  - Ferramentas MCP: `cut_auto_captions` e `cut_get_captions_job`.
- **Batida:** `GET /api/cut/media/:id/beats` e `cut_detect_beats` retornam o BPM e as batidas. O editor marca as batidas na régua, usa o ímã nelas e tem um botão para cortar os clipes na batida.
- **Estilos rápidos:** 6 presets que aplicam fonte, cores e glow a todos os textos e legendas, e o filtro de cor aos clipes.

O Editor 3D antigo, o `/studio` e tudo que dependia do worker Windows foram removidos. `/editor` e `/studio` redirecionam para `/cortes`.

## Pipeline de render

O render roda um job por vez em fila persistente e passa por três etapas:

1. **Segmentos.** Cada clipe vira um segmento `.mkv` (H.264 CRF 19 + PCM 48 kHz), com número exato de quadros (`trim=end_frame`) e áudio no tamanho exato (`apad` + `atrim=end_sample`). Clipes sem som recebem silêncio.
2. **Junção.** Os segmentos são juntados com o concat demuxer, em cópia de stream (sem recodificar).
3. **Mixagem.** O som dos clipes é mixado com as faixas (`adelay`, `afade`, `amix normalize=0` e `alimiter`). O vídeo vai em cópia, o áudio sai em AAC 192k e o MP4 usa `+faststart`.

Ao final, o QA confere três coisas: o arquivo tem vídeo e áudio, e a duração difere no máximo 0,25 s da esperada.

Se o servidor reiniciar no meio de um render, ele é marcado como "Interrompido" e os que estavam na fila voltam a ela.

Variáveis de ambiente opcionais:
- `CUT_FFMPEG_THREADS`: padrão 2.
- `CUT_X264_PRESET`: padrão `veryfast`.
- `CUT_KEEP_RENDERS`: padrão 30.
- `CUT_DATA_DIR`: padrão `MEDIAFORGE_DATA_DIR/cut`.

## API (sessão de admin)

| Método | Rota | Uso |
| --- | --- | --- |
| GET | `/api/cut/status` | Estado do render e limites |
| POST | `/api/cut/uploads` | `{filename,size,sha256?}` inicia o upload |
| PUT | `/api/cut/uploads/:id?offset=N` | Bloco binário de até 8 MB |
| POST | `/api/cut/uploads/:id/finish` | Finaliza o upload e retorna a mídia |
| GET/PATCH/DELETE | `/api/cut/media[/:id]` | Lista, renomeia e apaga (recusa se a mídia estiver em uso) |
| GET | `/api/cut/media/:id/file` | Arquivo com suporte a Range |
| GET | `/api/cut/media/:id/thumb` | Miniatura |
| GET/POST | `/api/cut/projects` | Lista e cria projetos |
| GET/PUT/DELETE | `/api/cut/projects/:id` | Lê, salva (`{project, expectedRevision}`) e apaga |
| POST | `/api/cut/projects/:id/render` | Envia para a fila de render |
| GET | `/api/cut/renders/:id` | Estado do render; quando pronto, traz `shareLink` assinado |
| GET | `/api/cut/renders/:id/file?download=1` | MP4 final |
| GET | `/v1/cut-download/:id?expires&signature` | Link assinado de 30 min (para o chat/MCP) |

Escritas exigem a mesma origem (`Origin` e `Sec-Fetch-Site`).

## MCP

São 12 ferramentas `cut_*`:

- `cut_status`
- `cut_list_media`
- `cut_upload_start`, `cut_upload_chunk`, `cut_upload_finish`
- `cut_list_projects`
- `cut_create_project`
- `cut_get_project`
- `cut_update_project`: `clips` e `tracks` substituem a lista inteira, como uma EDL
- `cut_render`: exige `confirm_render=true`
- `cut_get_render`
- `cut_list_renders`

As de leitura exigem `videos:read`; as de escrita, `videos:write`.

Fluxo típico pelo chat:
1. O usuário envia os clipes em `/cortes`.
2. Claude chama `cut_list_media`.
3. Claude monta a EDL com `cut_create_project` ou `cut_update_project`.
4. Claude chama `cut_render` e depois `cut_get_render` até obter o link de download.
