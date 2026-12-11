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

- `src/index.ts` monta tudo na primeira chamada de ferramenta (sem config, o MCP sobe e pede o
  `configurar_empresa`; ele e o `cadastrar_cliente` gravam o config e fazem remontar): config →
  estado em arquivo → `NfseClient` real (a open-nfse só carrega o certificado na primeira
  operação, para o erro de certificado/senha aparecer na conversa e não derrubar o MCP) →
  `criarServicoNfse` → `criarServidor`.
- `src/arquivos.ts`: escrita atômica, fila por arquivo e caminho livre para PDF, usados pelo config,
  pelo estado e pelos serviços.
- `src/server.ts`: as ferramentas MCP e o texto das respostas. Erros viram `isError` via
  `responder`; o que transmite à SEFIN passa por `confirmarNaTela`.
- `src/nfse/servico.ts`: a regra de negócio (prévia, emissão, listagem). Recebe tudo por injeção,
  por isso é testável com fakes.
- `src/estado.ts`: contador de nDPS, `RetryStore` e registro de notas em JSON com escrita atômica;
  produção restrita usa subpastas próprias. `src/trava.ts`: trava de arquivo entre processos (cada
  sessão sobe seu MCP).
- DAS: `src/simples.ts` calcula a alíquota efetiva (tabelas da LC 123, fator R, RBT12
  proporcional) e também alimenta o `pTotTribSN` da nota; `src/das.ts` declara e gera o DAS pela
  Integra Contador (`src/integra.ts`, hoje só no ambiente de demonstração).
- `src/fuso.ts` força `TZ=America/Sao_Paulo` e precisa ser o primeiro import do `index.ts`; o
  `vitest.config.ts` faz o mesmo para os testes pegarem erro de UTC.

## Invariantes que não podem quebrar

- Emitir, cancelar e declarar o PGDAS-D só depois de `elicitInput` aceito pelo usuário; `confirmar: true` vem do modelo e não
  basta. Cliente sem capability `elicitation` não emite.
- Nada de nota em dobro: a emissão roda sob a trava e só sai depois de resolver as DPS pendentes e
  conferir o ADN (salvo `mesmoAssim`). Os passos e o porquê estão em `docs/design.md`.
- Nunca reemitir nota autorizada cuja resposta veio ilegível.
- Senha do certificado nunca em log, resposta ou arquivo versionado.

## PRs

- Título em Conventional Commits em português (`feat: ...`, `fix(nfse): ...`); vira o assunto do
  commit.
- Seguir `.github/pull_request_template.md`, incluindo o risco para a emissão em produção.
- Mudança que toca a SEFIN ou o ADN (`src/nfse/`, `src/server.ts`, `src/config.ts`, `src/simples.ts`):
  antes de abrir o PR, rodar `npm run teste:restrita [cliente]` e marcar a caixa da produção
  restrita. O script usa uma cópia do config forçada para `producao-restrita`, emite, baixa e
  cancela uma nota de teste e aceita sozinho só perguntas desse ambiente.
- Merge pela skill `.claude/skills/pr-merge`, só a pedido explícito.
