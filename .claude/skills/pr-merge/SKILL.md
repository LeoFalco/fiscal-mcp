---
name: pr-merge
description: Mescla um pull request do fiscal-mcp no GitHub quando os checks obrigatórios passaram e o checklist do PR está fechado. Use quando pedirem "mescla o PR", "faz o merge do #N", "merge quando os checks passarem", ou /pr-merge.
---

# Mesclar um PR do fiscal-mcp

A `main` tem um ruleset: PR obrigatório, merge só por rebase, checks `verificar (ubuntu-latest)` e
`verificar (windows-latest)` obrigatórios. O `verificar (macos-latest)` roda mas é opcional (a
fila do macOS no GitHub demora); não espere por ele.

Mesclar só a pedido explícito do usuário, um PR por vez. Nunca use `--admin` nem mude o ruleset
para destravar um merge.

## 1. Achar o PR

Sem número, é o PR aberto do ramo atual: `gh pr view --json number,title,state,isDraft,headRefName`.
Nenhum ou mais de um: pergunte.

## 2. Conferir antes de mesclar

```bash
gh pr view <N> --json state,isDraft,mergeable,title,body,statusCheckRollup
```

Pare e reporte, sem mesclar, se:

- não está `OPEN`, é rascunho ou `mergeable` é `CONFLICTING` (rebase do ramo é pedido à parte);
- o título não segue Conventional Commits em português (`feat: ...`, `fix(nfse): ...`): o
  título vira o assunto do commit; corrija editando o PR, com o OK do usuário;
- algum check obrigatório falhou: diga qual e leia o log com `gh run view <id> --log-failed`;
- **o corpo tem caixa de checklist desmarcada** (`- [ ]`), sobretudo a de teste real em
  `producao-restrita`: é verificação prometida e não feita. Mostre a linha e pergunte.

Checks obrigatórios ainda rodando: espere com `gh pr checks <N> --watch --required` em segundo
plano (`run_in_background`), não com `sleep`.

Se o PR mexe em emissão (`src/nfse/`, `src/server.ts`, `src/config.ts`) e a seção "Risco para a
emissão em produção" não diz "nenhum", lembre o usuário do risco antes de mesclar.

## 3. Mesclar

```bash
gh pr merge <N> --rebase
gh pr view <N> --json state,mergedAt
```

O repositório apaga o ramo remoto sozinho. Depois, na cópia local:

```bash
git checkout main && git pull --ff-only && git branch -d <ramo> && git fetch --prune
npm run build
```

O `build` importa porque o MCP registrado no Claude Code roda o `dist/` desta pasta: sem ele, a
próxima sessão usa o código anterior. O processo que já está rodando só pega a mudança numa
sessão nova.

## 4. Reportar

Mesclado (com o commit da `main`), ou parado e por quê. Se não mesclou, diga que não mesclou.
