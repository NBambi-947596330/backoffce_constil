# Plano de limpeza e correção em produção — CONSTIL Backoffice

Data: 25/12/2026. Complementa [RELATORIO_ARQUITETURA.md](RELATORIO_ARQUITETURA.md)
e [RELATORIO_REDUNDANCIAS.md](RELATORIO_REDUNDANCIAS.md).

## Regra de ouro

**Rota preservada = método + caminho + payload + resposta continuam a funcionar
para quem já a usa.** Só se apaga/desliga uma rota depois de o consumidor ser
migrado e confirmado nos logs. Código duplicado elimina-se antes das funções:
extrai-se para `_shared/`, mantendo a mesma rota e o mesmo contrato.

O estado remoto não pôde ser revalidado hoje: o CLI devolveu **403** ao listar
funções (o login expirou ou perdeu privilégios). O último snapshot verificado é
de 24/12/2026. Antes de qualquer deploy: `supabase login`, confirmar
`supabase functions list` e comparar com o snapshot.

## Atualização importante: quem consome o checkout

Li o código-fonte dos dois frontends vizinhos. Ambos apontam para o mesmo
projeto Supabase (`avppbvsxayehguepyjkb`); o mais completo é
`backoffice_FULLSTAK`. O que ele chama:

| Rota / função | Quem chama hoje | Conclusão para limpeza |
|---|---|---|
| `user-api` | `AuthPage`, `ResetPasswordPage`, `PricingPage`, `PaymentSuccessPage` | **Manter.** É a API do portal; não tocar nas rotas |
| `create-stripe-checkout` | `MockCheckoutPage` quando `global_settings.payment_mode = 'stripe_live'` | **Não é legado.** É o checkout real, alvo da migração |
| `verify-stripe-payment` | `PaymentSuccessPage` (retorno do pagamento) | **Manter**; é o caminho de verificação do checkout real |
| `mock-stripe` | `MockCheckoutPage` quando `payment_mode != 'stripe_live'`; `PricingPage` e `MockCheckoutPage` usam **sempre** `validate-coupon` | **Não apagar já.** Primeiro ativar/validar o checkout real e mudar o modo; preservar `validate-coupon` até o frontend deixar de o usar |
| `stripe-connect` | `ProfilePage` (`status`, `onboard`, `dashboard`) | **Manter.** Há três chamadas reais |
| `create-user`, `submit-support-query` | `InfluencersPage`, `ManagersPage`, `SupportFormPage` | **Manter** |
| `user-api-test`, `user-api-v1-5` | Nenhuma referência em `src/` dos frontends | Fortes candidatos a retirar, depois de confirmar logs externos |
| `promote-to-admin`, `reveal-service-key` | Só no catálogo de integrações e i18n; não há invocação de negócio | **Desativar** (Fase 0 feita no código) |
| `contact-form`, `contact-form-1`, `send-email`, `sendgrid` | Não há chamadas diretas no `src/` atual; aparecem no catálogo / integrações | Confirmar logs antes de desligar |
| `nylas-webhook`, `process-email-ai` | Não há chamada no frontend | Confirmar tráfego; Nylas é declarado retirado pelo `ai-chat` |

O checkout atual faz:

1. `MockCheckoutPage` lê `global_settings.payment_mode` numa linha.
2. Se `payment_mode === 'stripe_live'` → `create-stripe-checkout` → redirect
   Stripe → `/payment-success` → `verify-stripe-payment`.
3. Caso contrário → `mock-stripe/create-payment-intent` → `confirm-payment`
   (credita sem cobrança real).
4. O cupão é sempre validado em `mock-stripe/validate-coupon`, mesmo em
   `stripe_live`.

O documento original dizia "desativar mock-stripe já". **Isso está errado
enquanto o modo de pagamento não for mudado**: quebraria o checkout atual. O
risco de crédito grátis mantém-se nesse modo; por isso migrar o checkout é P0.

Não consegui ler `payment_mode` via REST pública (a linha não é visível para o
role anon; resposta vazia). Confirmar na dashboard com service role:

```sql
select payment_mode from public.global_settings limit 1;
```

## Fase 0 — já aplicado no repositório (25/12/2026)

Nenhuma alteração remota foi feita. Estes patches estão no working tree:

1. **Removidos clones não publicados:** `supabase/functions/auth/` e
   `supabase/functions/auth-api/` (18 ficheiros) e os dois `files.zip` dentro
   deles.
   - `deno.json`: tasks `dev`/`start` passam a apontar para
     `supabase/functions/user-api/index.ts`.
   - `supabase/config.toml`: removido o bloco `[functions.auth-api]`.
2. **Removidos rascunhos de raiz:** `teste.ts`, `test-env.ts`,
   `test-env-simple.ts` (não são testes; não são usados por nenhuma função).
3. **`promote-to-admin`** — substituída a implementação de auto-promoção por um
   stub `410 Gone`. A URL continua a existir (não muda para 404), mas já não
   altera `user_roles`.
4. **`reveal-service-key`** — substituída a entrega da service role key por um
   stub `410 Gone`. A chave continua a exigir rotação.
5. **`stripe-webhook`** — fail-closed: sem `STRIPE_WEBHOOK_SECRET` devolve
   **500** sem processar; com secret exige `stripe-signature` válida (400 se
   faltar/inválida). O resto do handler não foi alterado.
6. **`nylas-webhook`** — removido o segredo literal de fallback; sem
   `NYLAS_WEBHOOK_SECRET` devolve 500; assinatura inválida devolve **401** (o
   bypass foi removido). Corrigido também um erro de tipos pré-existente no
   catch.
7. **`mock-stripe`** — kill-switch: quando
   `global_settings.payment_mode === 'stripe_live'`, todos os endpoints abaixo de
   `validate-coupon` devolvem **410**. `validate-coupon` continua disponível
   porque o frontend atual ainda o usa mesmo em modo real. No modo atual
   (mock) o comportamento não muda; é uma preparação de rollout. Corrigidos
   dois estreitamentos de tipos pré-existentes.
8. **`supabase/config.toml`** — registadas as flags `verify_jwt` observadas no
   remoto para as cinco funções que serão re-deployadas:
   `promote-to-admin=false`, `reveal-service-key=true`,
   `stripe-webhook=false`, `nylas-webhook=false`, `mock-stripe=false`.
   Sem isto, um deploy CLI poderia repor `verify_jwt=true` em webhooks.

Validação: `deno check` passa nos cinco entrypoints alterados
(`promote-to-admin`, `reveal-service-key`, `stripe-webhook`, `nylas-webhook`,
`mock-stripe`). Não foi possível testar o remoto nem fazer deploy.

### Deploy da Fase 0 (quando o login CLI voltar)

Antes: dar fetch ao projeto remoto atual, guardar uma cópia da versão publicada
de cada função (Dashboard → Edge Functions → código/versão, ou
`supabase functions download <fn> --use-api` para uma pasta isolada) e confirmar
que as flags `verify_jwt` continuam iguais às do snapshot.

**Ordem para não quebrar o Stripe:** o código do webhook agora falha fechado.
Se o endpoint Stripe tiver eventos ativos, configurar primeiro o signing secret:

1. Stripe Dashboard → Developers → Webhooks → endpoint cujo URL termina em
   `/functions/v1/stripe-webhook` → revelar/copiar o *signing secret* (`whsec_…`).
2. `supabase secrets set STRIPE_WEBHOOK_SECRET=<valor>` (nunca no git).
3. Só depois fazer deploy do `stripe-webhook`.

```powershell
# Reautenticar primeiro; o CLI atual devolve 403.
supabase login
supabase functions list

# Ações sem dependência de secrets/BD:
supabase functions deploy promote-to-admin   --no-verify-jwt
supabase functions deploy reveal-service-key
supabase functions deploy nylas-webhook      --no-verify-jwt
supabase functions deploy mock-stripe         --no-verify-jwt

# Só DEPOIS de configurar STRIPE_WEBHOOK_SECRET:
supabase functions deploy stripe-webhook      --no-verify-jwt
```

As flags estão também no `config.toml` local; `--no-verify-jwt` fica explícito
para as quatro que estavam `false` no remoto. O CLI tem de estar autenticado
com acesso para mudar estas funções; se o `deploy` pedir JWT para o
`promote-to-admin`/`stripe-webhook`, alguma coisa está errada — confirmar
`functions list` antes de continuar.

### Verificação e rotação (imediatamente depois)

- `promote-to-admin` e `reveal-service-key`: respostas 410; nenhum pedido
  autenticado deve conseguir alterar roles ou receber a chave.
- `nylas-webhook`: POST com assinatura inválida → 401; assinatura válida → igual
  ao fluxo anterior. Confirmar que o secret `NYLAS_WEBHOOK_SECRET` continua
  definido (estava no snapshot) e rodar o segredo/token Nylas que já esteve no
  código.
- `mock-stripe`: no modo atual, `validate-coupon` e checkout simulado
  continuam iguais; se `payment_mode` já entretanto for `stripe_live`, os
  endpoints de pagamento mock passam a 410 (desejado).
- **Rodar `SUPABASE_SERVICE_ROLE_KEY`** e quaisquer segredos que possam ter
  ficado expostos pela cadeia antiga. Rever logs de acesso a
  `promote-to-admin`/`reveal-service-key` desde que estão publicadas.
- `stripe-webhook`: sem assinatura deve dar 400; evento Stripe válido deve ser
  aceite. Se o secret não estiver acessível, **não** deployar o fail-closed em
  cima de um webhook ativo: primeiro obter o signing secret.

**Rollback:** os ficheiros tracked revertem com
`git restore -- supabase/functions/<fn>/index.ts` (volta ao código antigo,
inseguro — usar só temporariamente). `nylas-webhook` era untracked no snapshot;
manter cópia do estado atual e do antigo antes do deploy. O backup remoto é a
primeira linha de defesa.

## Fase 1 — migrar o checkout para Stripe real e retirar o simulador (P0)

Enquanto `payment_mode != 'stripe_live'`, `mock-stripe/create-payment-intent` +
`confirm-payment` permitem obter créditos sem qualquer cobrança. Isto é um
risco financeiro de produção, não um teste inofensivo; a rota não pode ser
simplesmente fechada antes de o checkout real estar funcional.

1. **Confirmar o modo atual** com service role:
   `select payment_mode from public.global_settings limit 1;`.
2. **Validar o caminho real de ponta a ponta** (idealmente em staging/testes
   Stripe; se for na conta live, usar o pacote mais barato e reembolsar):
   - `create-stripe-checkout` devolve URL Stripe; `STRIPE_SECRET_KEY` existe.
   - Pagamento concluído → `/payment-success?session_id=...` →
     `verify-stripe-payment` marca `payment_transactions= succeeded`, ativa
     `subscriptions`, adiciona créditos em `user_credits`/`user_credit_wallets`,
     cria `sales`, `credit_transactions` e `commissions` uma única vez.
   - Para subscrições: o webhook Stripe (assinado) trata `invoice.paid`,
     `customer.subscription.deleted`, `invoice.payment_failed`. Confirmar que o
     endpoint configurado no Stripe aponta para o URL certo e que
     `STRIPE_WEBHOOK_SECRET` está definido.
   - Testar idempotência: recarregar `/payment-success` ou repetir webhook não
     pode duplicar créditos/comissões.
3. **Só então mudar** `global_settings.payment_mode = 'stripe_live'` (fazer
   backup do valor anterior).
   O `MockCheckoutPage` passa a usar `create-stripe-checkout` e o
   `verify-stripe-payment` já existente; não é preciso remover rotas.
4. Como o guard da Fase 0 já está no `mock-stripe`, após a mudança desse modo
   `create-payment-intent`, `confirm-payment`, `/webhook` e `/events` devolvem
   410. Confirmar 410 e confirmar que o checkout real funciona.
5. **Preservar `validate-coupon`:** o frontend ainda o chama em `PricingPage` e
   `MockCheckoutPage`, mesmo em `stripe_live`. Só depois de mudar o frontend
   para `user-api /validate-coupon` se pode retirar por completo
   `mock-stripe`.
6. Atualizar o catálogo `src/lib/integrations.ts` / i18n do frontend quando
   remover a função; hoje o catálogo apenas faz pings (OPTIONS/HEAD), não é
   consumidor de negócio.

Critério de saída da Fase 1: zero pagamentos mock em produção, checkout real
com pelo menos uma compra de teste bem-sucedida e idempotente, endpoint Stripe
assinado, e `mock-stripe` apenas com `validate-coupon` (ou removido após o
frontend migrar essa chamada).

## Fase 2 — fechar os outros riscos sem quebrar rotas

### 2.1 Funções de email abertas

- **`user-api-test`**: sem referências no frontend atual, mas está ACTIVE e
  expõe `sendgrid/*` público. Antes de desligar, olhar logs de invocação
  (incluindo chamadas externas/manuais). Se zero durante uma janela acordada
  (por exemplo 7 dias), desligar primeiro os endpoints `sendgrid/*` com 410 e
  manter o resto; após mais uma janela sem tráfego, retirar a função. Se houver
  tráfego legítimo, migrar esses clientes para `user-api`.
- **`sendgrid`**: tem 15 rotas sem auth, **mas** a `user-api-v1-5` chama-o por
  HTTP para OTP/welcome/reset. Ordem: (a) retirar/monitorizar v1-5; (b) se
  v1-5 ficar, criar um segredo partilhado no cliente
  `_lib/sendgrid-client.ts` e exigi-lo no `sendgrid`; (c) só depois desligar o
  acesso público. Não apagar antes de remover essa dependência.
- **`send-email`**: não é chamado pelo frontend atual; o catálogo diz “usado por
  automações” mas não há código que o invoque. Perguntar/ver logs de automações
  externas (n8n, scripts, etc.); se zero, apagar ou pôr atrás de auth. O
  remetente Gmail pessoal no código é um resíduo forte.

### 2.2 Código morto e funções duplicadas

- **`user-api-v1-5` e `user-api-test`**: nenhuma chamada no frontend atual.
  Confirmar logs e clientes externos. Sugestão: manter 7 dias em observação;
  desligar com 410 (ou remover rota a rota) e depois apagar. `user-api` é a API
  que o portal usa e não deve ser tocado nesta fase.
- Antes de retirar `user-api-v1-5`, notar que ela é a única chamadora conhecida
  do `sendgrid` standalone; planear as duas em conjunto.
- **`nylas-webhook`/`process-email-ai`**: Nylas já é declarado retirado pelo
  `ai-chat`. Depois do fail-closed da Fase 0, confirmar logs zero e remover
  ambos + secrets Nylas; se houver tráfego legítimo, migrar primeiro.
- **`contact-form` vs `contact-form-1`**: o frontend atual não as chama (só
  catálogo); o site institucional pode chamar uma delas. Ver logs do Supabase
  por alguns dias; manter a que recebe tráfego e redirecionar/atualizar o site
  antes de apagar a outra.
- **`sync-contact-to-ghl` vs `retry-pending-ghl-sync`**: são complementares
  (envio inicial e retry), não duplicados. Extrair o mapeamento comum para
  `_shared/ghl.ts`; proteger com segredo de cron. O mesmo para
  `reconcile-ghl-contacts`.
- **jobs** `expire-trials`, `unlock-commissions`: verificar quem os agenda
  (cron/pg_cron) e passar a exigir segredo de cron ou service role; o
  `verify_jwt=true` sozinho não distingue role.

### 2.3 Configurações que estão a quebrar fluxos

- **`sendgrid-inbound`**: definir `SENDGRID_INBOUND_BASIC_USER`,
  `SENDGRID_INBOUND_BASIC_PASS`, `SENDGRID_INBOUND_HMAC_SECRET`,
  `SENDGRID_INBOUND_DOMAIN` e publicar com `verify_jwt=false` (o SendGrid não
  envia JWT de projeto). Confirmar a Basic Auth e o Reply-To configurados no
  SendGrid Inbound Parse. Enquanto não estiver, o Reply-To cai para IMAP
  (`FOLLOWUP_IMAP_USER/PASSWORD`, já configurados); não é silencioso, mas o
  reply tracking por token assinado não funciona.
- **Stripe**: além de `STRIPE_WEBHOOK_SECRET`, confirmar `STRIPE_SECRET_KEY`.
  Não há secret para assinar webhooks no snapshot de 49 secrets.
- **GHL**: a URL do webhook está hardcoded em dois ficheiros. Mover para
  `GHL_WEBHOOK_URL` (secret), atualizar os chamadores e rodar a URL. Confirmar
  se `GHL_API_KEY`/`GHL_LOCATION_ID` estão ativos e se a sincronização é real.
- Rever a lista completa na aba Achados do [mapa interativo](MAPA_ARQUITETURA_INTERATIVO.html).

## Fase 3 — eliminar a duplicação de código sem mexer nas rotas

Esta é a “limpeza” que preserva 100% das URLs: os módulos passam a ter uma
única implementação em `supabase/functions/_shared/`, e as funções existentes
importam-na em vez de manter cópias.

1. **`emailAutomationCore.ts` (6 cópias → 1)**:
   - mover a versão canónica de 1.138 linhas para
     `supabase/functions/_shared/emailAutomationCore.ts`;
   - substituir as cópias em `ai-chat`, `estimate-esign`,
     `process-estimate-followups`, `user-api` por re-export
     (`export * from "../_shared/emailAutomationCore.ts";`) enquanto existirem
     importações antigas;
   - `sendgrid-inbound` e `sendgrid-webhook` usam a versão antiga de 734 linhas;
     confirmar que todos os símbolos importados existem na nova (a análise de
     linhas mostrou que o conteúdo antigo é subconjunto) e migrar. Testar
     `verifySendGridEventSignature`, `verifyBasicAuthHeader`, etc.
   - **Importante:** o código dos webhooks SendGrid é sensível; correr
     `deno check` e testes de função pura antes de redeployar. Um módulo
     `_shared` é copiado no bundle de cada função: redeployar todas as funções
     consumidoras quando ele mudar.
2. **`estimateSigningCore.ts` (4 cópias → 1)**:
   - há duas versões: 1.048 linhas (`ai-chat`, `user-api`) e 1.101 linhas
     (`estimate-esign`, `process-estimate-followups`). Unificar na mais recente
     só depois de diff de assinaturas e de `deno check` nos quatro
     consumidores; a diferença de ~53 linhas pode ser uma evolução compatível,
     mas tem de ser verificada, não presumida.
3. **CORS, `json`, validação, rate-limit**: consolidar em `_shared/` sem alterar
   as respostas HTTP; fazer uma função de cada vez.
4. **Remover `@sendgrid/mail`** de `package.json`/`package-lock.json` (não é
   importado) e os restos de README/rascunhos; manter os relatórios de análise.
5. Critérios: `deno check` verde; sem mudar métodos, caminhos, headers, códigos
   de estado nem payloads; testar funções puras (assinatura de token,
   classificação de outcome, normalização de email) com `deno test`; deploy
   individual + observação.

### O que **não** se deve “limpar” por parecer duplicado

- `create-stripe-checkout` e `verify-stripe-payment` **são o checkout real**
  referenciado pelo frontend em modo `stripe_live`; não são legado.
- `mock-stripe` é hoje o caminho chamado em modo mock e o `validate-coupon` é
  usado sempre; só sai depois da migração do frontend.
- `ghl-webhook`, `sync-contact-to-ghl`, `retry-pending-ghl-sync`,
  `reconcile-ghl-contacts` cobrem sentidos/gatilhos diferentes.
- `estimate-esign` (API pública de assinatura) e `process-estimate-followups`
  (worker de envio/retries) cooperam no mesmo fluxo, mas não são a mesma coisa.
- `sendgrid-webhook` (eventos de entrega) e `sendgrid-inbound` (respostas) são
  eventos diferentes.
- `ai-chat` e `constil-remodel` são produtos de IA diferentes.
- `submit-support-query` grava `support_queries`; formulários gravam
  `contact_messages`.

## Fase 4 — remoção de funções/rotas (só com evidência)

Para cada candidata (`user-api-test`, `user-api-v1-5`, `send-email`, etc.):

1. recolher logs de invocação no Supabase (e referências no frontend/outros
   clientes) durante uma janela acordada — sugestão: 7 dias; para rotas de
   pagamento/email, 14 dias;
2. anunciar depreciação e devolver **410** durante mais 7 dias (mantendo a rota
   viva para métricas e mensagem clara);
3. só então remover a função remota e o código local;
4. atualizar `lib/integrations.ts`, i18n e documentação do frontend;
5. guardar versão/last-known-good e caminho de rollback.

Não apagar por “zero referências no frontend” apenas: pode haver chamadas
externas, plugins, cron, Database Webhooks ou scripts. Zero logs + janela de
410 é a condição de segurança.

## Checklist de deploy (para cada função)

- [ ] `supabase login` e `supabase functions list` confirmam acesso e flags.
- [ ] cópia da versão remota atual guardada.
- [ ] segredos necessários definidos antes do deploy (`STRIPE_WEBHOOK_SECRET`,
      `NYLAS_WEBHOOK_SECRET`, etc.).
- [ ] `deno check <função>` passa.
- [ ] deploy individual; não usar `--all` sem necessidade.
- [ ] `verify_jwt` da função inalterado (comparar antes/depois).
- [ ] testes de sucesso e de segurança (401/400/410) após deploy.
- [ ] observar logs alguns minutos; rollback disponível.

**Ordem P0 recomendada resumida:**

1. reautenticar CLI + backup + rodar `SUPABASE_SERVICE_ROLE_KEY` se houver risco;
2. publicar stubs `promote-to-admin`/`reveal-service-key` e `nylas-webhook`
   corrigido;
3. configurar `STRIPE_WEBHOOK_SECRET` e publicar `stripe-webhook` fail-closed;
4. publicar o kill-switch do `mock-stripe`;
5. validar e ativar o checkout `stripe_live`, depois retirar o simulador;
6. só então atacar `user-api-test`, `send-email`, `user-api-v1-5`, `sendgrid`
   com base em logs;
7. fazer a unificação de código em `_shared/` e, por fim, as remoções de rotas.
