# fiscal-mcp

MCP local para emitir a NFS-e mensal no Sistema Nacional NFS-e (e, na fase 2, gerar o DAS do
Simples Nacional pela API Integra Contador). Desenho em [`docs/design.md`](docs/design.md).

## Ferramentas

| Ferramenta           | O que faz                                                                                                                                                                                     |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `emitir_nfse`        | Sem `confirmar`, mostra a prévia. Com `confirmar: true`, emite, gera o PDF (DANFSe) e guarda o XML. Recusa se a competência já tiver nota para o tomador, inclusive nota emitida pelo portal. |
| `listar_nfse_do_mes` | Lista as notas de uma competência (`MM/AAAA`), juntando as do MCP e as do portal (ADN), e soma a receita.                                                                                     |

## Instalação

1. Certificado A1 do CNPJ:

   ```bash
   mkdir -p ~/.config/fiscal-mcp
   cp "<arquivo>.pfx" ~/.config/fiscal-mcp/cert.pfx && chmod 600 ~/.config/fiscal-mcp/cert.pfx
   ```

2. Senha do certificado no Keychain (o comando pede a senha; ela não fica no histórico):

   ```bash
   security add-generic-password -s fiscal-mcp -a cert-password -w
   ```

3. `~/.config/fiscal-mcp/config.json`:

   ```json
   {
     "certificadoPfx": "/Users/<você>/.config/fiscal-mcp/cert.pfx",
     "pastaSaida": "/Users/<você>/Documents/fiscal-mcp/notas",
     "ambiente": "producao-restrita"
   }
   ```

   Os demais campos têm padrão (emitente, tomador ACME, serviço 01.01.01, NBS 115025000, valor
   R$ 5.000,00, `percentualTributosSN` 6). Troque `ambiente` para `producao` só depois de uma
   emissão de teste bem-sucedida na produção restrita.

4. Build e registro no Claude Code:

   ```bash
   npm ci && npm run build
   claude mcp add -s user fiscal-mcp -- node ~/fiscal-mcp/dist/index.js
   ```

O estado (contador de DPS, pendentes, notas e XML) fica em `~/.local/share/fiscal-mcp/`.

## Desenvolvimento

```bash
npm run check   # lint (Biome), typecheck, testes (Vitest) e build
```

A CI roda o mesmo em todo push e pull request, só com fakes: nada de certificado nem SEFIN.
