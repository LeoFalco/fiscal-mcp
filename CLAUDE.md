# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Servidor MCP (stdio) que emite NFS-e no Sistema Nacional NFS-e para PJ do Simples Nacional, sobre a
biblioteca `open-nfse`. Código, mensagens, testes e commits em português. Desenho e antiobjetivos em
`docs/design.md`; uso e config no `README.md`.

## Comandos

```bash
npm ci
npm run check                        # lint (biome ci) + typecheck + testes + build: o mesmo da CI
npm run format                       # biome check --write
npm test -- test/server.test.ts      # um arquivo
npm test -- -t "trecho do nome"      # um teste pelo nome
```

A CI roda em Linux, macOS e Windows, só com fakes (`NfseClientFake` de `open-nfse/testing`):
nada de certificado nem SEFIN nos testes. Caminhos precisam funcionar no Windows.

## Arquitetura

- `src/index.ts` monta tudo: config → estado em arquivo → `NfseClient` real embrulhado em
  `clientePreguicoso` (certificado/senha só são lidos na primeira chamada, para o erro aparecer na
  conversa e não derrubar o MCP) → `criarServicoNfse` → `criarServidor`.
- `src/server.ts`: as duas ferramentas MCP (`emitir_nfse`, `listar_nfse_do_mes`) e o texto das
  respostas. Erros viram `isError` via `responder`.
- `src/nfse/servico.ts`: a regra de negócio (prévia, emissão, listagem). Recebe tudo por injeção
  (`cliente`, `config`, `registro`, `retryStore`, `agora`), por isso é testável com fakes.
- `src/estado.ts`: contador de nDPS, `RetryStore` e registro de notas em JSON com escrita atômica;
  produção restrita usa subpastas próprias. `src/trava.ts`: trava de arquivo entre processos (cada
  sessão sobe seu MCP).
- `src/fuso.ts` força `TZ=America/Sao_Paulo` e precisa ser o primeiro import do `index.ts`; o
  `vitest.config.ts` faz o mesmo para os testes pegarem erro de UTC.

## Invariantes que não podem quebrar

- Emitir só depois de `elicitInput` aceito pelo usuário; `confirmar: true` vem do modelo e não
  basta. Cliente sem capability `elicitation` não emite. O Claude Code mostra só as 3 primeiras
  linhas da pergunta: valor, ambiente e tomador ficam nelas.
- Ordem da emissão, sob a trava: reenviar DPS pendentes → recusar se ainda houver pendente →
  sincronizar com o ADN e recusar se o cliente já tem nota na competência (salvo `mesmoAssim`;
  nota ilegível conta para todos) → emitir → registrar antes de gravar XML/PDF.
- Nunca reemitir nota autorizada cuja resposta veio ilegível.
- Senha do certificado (`FISCAL_MCP_CERT_PASSWORD` ou Keychain do macOS) nunca em log, resposta ou
  arquivo versionado.

## PRs

- Título em Conventional Commits em português (`feat: ...`, `fix(nfse): ...`); vira o assunto do
  commit (merge só por rebase).
- Seguir `.github/pull_request_template.md`, incluindo o risco para a emissão em produção.
- Merge pela skill `.claude/skills/pr-merge`, só a pedido explícito.
