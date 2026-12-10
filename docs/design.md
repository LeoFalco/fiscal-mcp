# fiscal-mcp: desenho

## Para quê

Emitir a NFS-e mensal de uma PJ do Simples Nacional sem abrir o portal: pedir ao assistente
"emite a nota de dezembro da acme" e receber o PDF.

## Antiobjetivos (falha mesmo que funcione)

- Emitir sem o usuário aceitar o resumo na tela (elicitation do MCP); `confirmar: true` vem do
  modelo e não basta.
- Duas notas para o mesmo cliente e competência sem `mesmoAssim: true`.
- Senha do certificado em arquivo versionado, log ou resposta da ferramenta.
- Reemitir uma nota autorizada cuja resposta veio ilegível.
- Cancelar ou declarar o PGDAS-D sem o usuário aceitar na tela, como na emissão.

## Abordagens consideradas

| Abordagem                               | Troca                                                                 | Decisão       |
| --------------------------------------- | --------------------------------------------------------------------- | ------------- |
| MCP pequeno sobre a `open-nfse` (MIT)   | Sem banco, fila nem servidor HTTP; estado em JSON local               | **Escolhida** |
| Fork de um emissor completo self-hosted | Herda banco, fila e licença copyleft para emitir poucas notas por mês | Descartada    |
| Automatizar o portal pelo navegador     | Login por certificado e captcha no download do DANFSe                 | Descartada    |

## Como funciona

- **Config** em JSON (`src/config.ts`), validado com zod. Clientes por apelido; o serviço do
  cliente vence o geral.
- **Estado local** (`src/estado.ts`): contador de nDPS, `RetryStore` da `open-nfse` e registro
  das notas, com escrita atômica. A produção restrita usa subpastas próprias.
- **Emissão** (`src/nfse/servico.ts`), sob uma trava de arquivo:
  1. reenvia as DPS pendentes e registra as que a SEFIN autorizou nesse meio-tempo;
  2. recusa se ainda houver pendente;
  3. sincroniza com o ADN por NSU (`cnpjConsulta` = emitente) e recusa se o cliente já tem nota
     na competência, salvo `mesmoAssim`; nota ilegível sem tomador conta para todos;
  4. emite (série 900, `dhEmi` 1 minuto no passado porque a SEFIN de produção atrasa), registra
     antes de gravar XML e PDF e gera o DANFSe.
- **Cancelamento** (evento 101101), sob a mesma trava: reenvia pendentes, sincroniza o ADN e só
  cancela nota do emitente que conste no registro. Cancelada, deixa de bloquear a competência e
  de contar na receita; eventos de cancelamento vindos do ADN (portal, substituição, ofício)
  marcam a nota do mesmo jeito.
- **Senha** (`src/segredos.ts`): `FISCAL_MCP_CERT_PASSWORD`, ou o Keychain no macOS.

## DAS (Simples Nacional)

- **Fase A, sem custo:** `configurar_empresa` grava o config inteiro pela conversa (o MCP sobe sem
  config e pede o onboarding). O perfil do Simples (anexo III ou V, folha mensal, início de
  atividade) dá a alíquota efetiva pelas tabelas da LC 123 (`src/simples.ts`), com fator R e RBT12
  proporcional no primeiro ano. `calcular_das` mostra o valor estimado; a nota passa a levar a
  alíquota efetiva do mês em vez do `percentualTributosSN` fixo.
- **Fase B, Integra Contador do SERPRO (paga):** `declarar_simples` simula a declaração
  (`indicadorTransmissao: false`), mostra na tela o valor que o SERPRO calculou e, aceito, transmite
  com esses valores em `valoresParaComparacao`: o SERPRO recusa se o cálculo mudar no meio.
  `gerar_das` baixa o PDF. Hoje só no ambiente de demonstração, que devolve sempre a mesma resposta
  fictícia.
- **Pendente para produção:** preço por chamada, autenticação mTLS com consumer key e secret, e se a
  empresa declarando por conta própria dispensa procuração (`role-type`).
- Toda a receita precisa sair em NFS-e pelo Sistema Nacional: o RBT12 vem do ADN.

## Fora do escopo

Substituição, tomador pessoa física ou estrangeiro, ISS retido, regimes fora do
Simples ME/EPP, retificação do PGDAS-D e receita fora da NFS-e.
