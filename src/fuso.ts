// A open-nfse lê e grava datas como meia-noite de Brasília, e a competência sai do mês local:
// fora desse fuso, uma nota do dia 1 cairia no mês anterior e escaparia da trava.
process.env.TZ = 'America/Sao_Paulo';
