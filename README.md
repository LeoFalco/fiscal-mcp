# fiscal-mcp

Servidor MCP que emite NFS-e pelo [Sistema Nacional NFS-e](https://www.gov.br/nfse) direto da
conversa com o seu assistente (Claude Code, Claude Desktop ou outro cliente MCP). Feito para
PJ do Simples Nacional (ME/EPP) que presta serviço para alguns clientes fixos e emite uma nota
por cliente por mês.

Por baixo usa a [`open-nfse`](https://www.npmjs.com/package/open-nfse): monta a DPS, assina
com o seu certificado A1 e transmite à SEFIN Nacional. O DANFSe sai em PDF na pasta que você
escolher.

> **Aviso:** a nota fiscal é um documento com efeito tributário. O ambiente padrão é a produção,
> com validade fiscal: para testar, use `"ambiente": "producao-restrita"`. Confira o resumo
> antes de confirmar e, na dúvida, fale com o seu contador. O software vem sem garantia (licença MIT).

## Ferramentas

| Ferramenta           | O que faz                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `emitir_nfse`        | Sem `confirmar`, mostra a prévia. Com `confirmar: true`, emite, gera o PDF e guarda o XML. Recusa se o cliente já tiver nota na competência, inclusive emitida pelo portal; `mesmoAssim: true` libera uma segunda nota de propósito.                                                                                                                                                                                                                                                                                      |
| `listar_nfse_do_mes` | Lista as notas de uma competência (`MM/AAAA`), do MCP e do portal (ADN), e soma a receita sem as canceladas. Aceita `cliente` para filtrar.                                                                                                                                                                                                                                                                                                                                                                               |
| `cancelar_nfse`      | Cancela uma nota pela chave de acesso, com `motivo` (`erro-emissao`, `servico-nao-prestado` ou `outros`) e `justificativa` (15 a 255 caracteres). Mesma regra da emissão: sem `confirmar`, só mostra; com `confirmar: true`, você aceita na tela. Cancelada, a competência fica livre para a nota certa.                                                                                                                                                                                                                  |
| `baixar_nfse`        | Devolve o PDF de uma nota pela chave. Se o arquivo sumiu, busca a nota na SEFIN e gera de novo.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `resumo_faturamento` | Receita bruta dos 12 meses anteriores à competência (RBT12, a base da alíquota do DAS), mês a mês, e o acumulado do ano frente ao teto do Simples.                                                                                                                                                                                                                                                                                                                                                                        |
| `cadastrar_cliente`  | Grava um tomador novo (apelido, CNPJ, nome e `valorPadrao`) no arquivo de config, com o serviço padrão. Não altera cliente existente.                                                                                                                                                                                                                                                                                                                                                                                     |
| `configurar_empresa` | Cria ou atualiza o config pela conversa (onboarding): certificado, emitente, serviço, pastas, ambiente, perfil do Simples e Integra Contador. Com o CNPJ, consulta a BrasilAPI (dados públicos da Receita) para o município e para sugerir anexo e início de atividade. Sem perfil do Simples, abre um formulário na tela já preenchido com essas sugestões e uma folha de 28% da média faturada, para você confirmar ou corrigir, a menos que a chamada mande `percentualTributosSN`. Não recebe a senha do certificado. |
| `calcular_das`       | Estima o DAS de uma competência (padrão: mês anterior) pelo perfil do Simples: RBT12, fator R, anexo, alíquota efetiva, valor e vencimento.                                                                                                                                                                                                                                                                                                                                                                               |
| `declarar_simples`   | Declara o PGDAS-D pela API Integra Contador do SERPRO. Sem `confirmar`, simula e mostra o valor calculado pelo SERPRO; com `confirmar: true`, você aceita na tela e a declaração é transmitida com esses mesmos valores.                                                                                                                                                                                                                                                                                                  |
| `gerar_das`          | Gera a guia do DAS de uma competência declarada e grava o PDF.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

A prévia, a listagem e o resumo avisam quando o certificado vence em 30 dias ou menos.

Parâmetros de `emitir_nfse`: `cliente` (apelido no config; obrigatório se houver mais de um),
`competencia` (`MM/AAAA`, padrão: mês atual), `valor` (padrão: o `valorPadrao` do cliente),
`confirmar` e `mesmoAssim`.

## Confirmação pelo usuário

O parâmetro `confirmar` é passado pelo assistente, então não prova que você concordou. Antes de
transmitir, o MCP pergunta direto a você, numa caixa de confirmação do cliente (recurso
_elicitation_ do MCP), com ambiente, competência, tomador, serviço e valor. Só emite se você
aceitar. Cliente MCP sem esse recurso não emite.

## Requisitos

- Node.js 22.19 ou mais novo.
- Certificado digital A1 (`.pfx` ou `.p12`) do CNPJ emitente.
- O município do emitente precisa ter aderido ao Sistema Nacional NFS-e.

## Instalação

### 1. Certificado

Guarde o `.pfx` num lugar só seu, por exemplo `~/.config/fiscal-mcp/cert.p12`, com permissão
restrita (`chmod 600` no macOS e Linux).

### 2. Senha do certificado

O MCP procura a senha nesta ordem:

1. Variável de ambiente `FISCAL_MCP_CERT_PASSWORD`, em qualquer sistema. Defina-a no bloco
   `env` do cliente MCP, não num arquivo versionado.
2. No macOS, o Keychain (o comando pede a senha e ela não fica no histórico do shell):

   ```bash
   security add-generic-password -s fiscal-mcp -a cert-password -w
   ```

### 3. Configuração

Por padrão o arquivo fica em `~/.config/fiscal-mcp/config.json`. A variável `FISCAL_MCP_CONFIG`
aponta para outro caminho. Sem o arquivo, o MCP sobe mesmo assim e pede o onboarding: diga ao
assistente os dados da empresa e ele grava o config com `configurar_empresa`; os clientes entram
com `cadastrar_cliente`.

```json
{
  "certificado": "/home/voce/.config/fiscal-mcp/cert.p12",
  "pastaSaida": "/home/voce/Documentos/notas",
  "emitente": { "cnpj": "11222333000181", "codMunicipio": "3550308" },
  "simples": { "anexo": "III", "folhaMensal": 0 },
  "servico": {
    "cTribNac": "010101",
    "cNBS": "115025000",
    "descricao": "Desenvolvimento de software sob encomenda"
  },
  "clientes": {
    "acme": { "cnpj": "99888777000100", "nome": "ACME LTDA", "valorPadrao": 5000 },
    "beta": {
      "cnpj": "11444777000161",
      "nome": "BETA LTDA",
      "valorPadrao": 800,
      "servico": { "cTribNac": "010701", "cNBS": "115013000", "descricao": "Suporte técnico" }
    }
  },
  "nomePdf": "NFS-e {numero} {cliente} {AAAA}-{MM}.pdf"
}
```

| Campo                  | O que é                                                                                                                                                                                                                                 |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `certificado`          | Caminho do `.pfx` ou `.p12`.                                                                                                                                                                                                            |
| `ambiente`             | Opcional. `producao` (padrão) ou `producao-restrita` (teste, sem validade). O teste guarda estado e PDFs numa subpasta à parte.                                                                                                         |
| `pastaSaida`           | Onde os PDFs são gravados.                                                                                                                                                                                                              |
| `pastaEstado`          | Opcional. Contador de DPS, pendências, registro de notas e XMLs. Padrão: `~/.local/share/fiscal-mcp`.                                                                                                                                   |
| `emitente`             | CNPJ (14 dígitos, sem pontuação) e código IBGE do município (7 dígitos).                                                                                                                                                                |
| `simples`              | Perfil do Simples: `anexo` (`III` ou `V`), `folhaMensal` (pró-labore mais salários com encargos, para o fator R) e, no primeiro ano, `inicioAtividade` (`AAAA-MM`). Com ele, a nota leva a alíquota efetiva do mês e o DAS é calculado. |
| `percentualTributosSN` | Só sem `simples`: percentual fixo dos tributos do Simples na nota.                                                                                                                                                                      |
| `integraContador`      | Opcional. `{ "ambiente": "demonstracao" }` liga `declarar_simples` e `gerar_das` no ambiente de demonstração do SERPRO, que devolve sempre a mesma resposta fictícia. Produção ainda não.                                               |
| `servico`              | Código de tributação nacional (`cTribNac`), NBS e descrição. Vale para todos os clientes que não tiverem o próprio.                                                                                                                     |
| `clientes`             | Um apelido por cliente, com CNPJ, nome, `valorPadrao` em reais e, se quiser, um `servico` próprio. Dois apelidos não podem ter o mesmo CNPJ.                                                                                            |
| `nomePdf`              | Opcional. Modelo do nome do PDF, com `{numero}`, `{cliente}`, `{AAAA}`, `{MM}` e `{Mmm}` (mês abreviado: Jan, Fev...).                                                                                                                  |

Para a primeira nota, vale uma rodada com `"ambiente": "producao-restrita"` antes.

### 4. Registro no cliente MCP

Claude Code:

```bash
claude mcp add -s user fiscal-mcp -- npx -y github:LeoFalco/fiscal-mcp
```

Para passar a senha por variável:

```bash
claude mcp add -s user fiscal-mcp -e FISCAL_MCP_CERT_PASSWORD=... -- npx -y github:LeoFalco/fiscal-mcp
```

Claude Desktop e outros clientes: registre o comando `npx -y github:LeoFalco/fiscal-mcp`, com a
variável no bloco `env` se for usá-la. O pacote não está no npm: o `npx` baixa do GitHub e
compila na primeira execução. Para fixar uma versão, use `github:LeoFalco/fiscal-mcp#<tag>`.

Se preferir rodar de um clone:

```bash
git clone https://github.com/LeoFalco/fiscal-mcp.git && cd fiscal-mcp
npm ci
claude mcp add -s user fiscal-mcp -- node "$PWD/dist/index.js"
```

## Como funciona a trava contra nota em dobro

Antes de emitir, o MCP baixa do ADN (Ambiente de Dados Nacional) as notas novas do emitente,
inclusive as feitas pelo portal, e confere se o cliente já tem nota na competência. Uma nota que
volta ilegível do ADN não diz o tomador, então conta como existente para todos os clientes
daquele mês: a prévia avisa, e `mesmoAssim: true` libera. Se a SEFIN não responder, a DPS fica
guardada e é reenviada na próxima chamada antes de qualquer nota nova, para não gerar duas.
Nota cancelada, pelo MCP ou pelo portal, deixa de contar.

## Limitações

- Só CNPJ como tomador, sem substituição de nota e só ME/EPP do Simples Nacional.
- O ADN de produção às vezes derruba a conexão. Repetir a chamada resolve.

## Desenvolvimento

```bash
npm ci
npm run check   # lint (Biome), typecheck, testes (Vitest) e build
```

A CI roda o mesmo no Linux, no macOS e no Windows, só com fakes: nada de certificado nem SEFIN.

Desenho e decisões em [`docs/design.md`](docs/design.md).
