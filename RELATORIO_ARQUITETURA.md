# CONSTIL Backoffice — arquitetura, ligações e decisão de descarte

**Snapshot:** 24/12/2026 · projeto Supabase vinculado · inclui a árvore local
(com ficheiros ainda não versionados) e os metadados/schema do remoto.
Não alterei código, dados ou funções remotas. Não explorei vulnerabilidades.

> **Relatório interativo:** abra [MAPA_ARQUITETURA_INTERATIVO.html](MAPA_ARQUITETURA_INTERATIVO.html)
> para navegar o mapa, pesquisar as 33 funções, reproduzir os 9 fluxos e filtrar
> as decisões. É um ficheiro único, offline. O relatório de redundâncias anterior
> está em [RELATORIO_REDUNDANCIAS.md](RELATORIO_REDUNDANCIAS.md).

> **Atualização 25/12/2026 — consumidores reais.** A leitura do frontend atual
> (`backoffice_FULLSTAK`) confirmou que `create-stripe-checkout` e
> `verify-stripe-payment` **são o checkout real** (modo `stripe_live`) e que
> `mock-stripe` ainda é usado no modo simulado — além de `validate-coupon`,
> que o frontend chama sempre. Logo, a classificação de “consolidar/desativar”
> dessas funções na secção 5 fica superada: são o caminho de pagamento a
> preservar/migrar, não lixo a apagar. A Fase 0 já aplicada e a ordem correta
> estão em [PLANO_LIMPEZA_PRODUCAO.md](PLANO_LIMPEZA_PRODUCAO.md).

## 1. Sumário executivo

O repositório é o **backend de um backoffice SaaS de construção/remodelação**:
gestão de conta, planos de créditos e assinaturas, orçamentos e faturas,
orçamentação por IA a partir de plantas, um “Remodel Studio” com IA, assinatura
eletrónica de orçamentos, follow-up automático por email e sincronização de
leads/CRM. Há ainda uma camada herdada de marketing/afiliados (cupões,
influencers, vendas, comissões).

Não há frontend neste repositório. As funções expõem HTTP/JSON, usam Supabase
Auth/Postgres/Storage e falam com serviços externos (Stripe, SendGrid, Nylas,
IMAP, GoHighLevel, Meta, Fireworks, OpenAI, Apify, um worker FastAPI e AWS S3).

| Facto verificado | Valor |
|---|---:|
| Edge Functions ACTIVE no remoto | **33** |
| Conteúdo remoto igual ao local | 33 de 33 (após normalizar CRLF→LF) |
| Pastas locais não publicadas | 2 (`auth/`, `auth-api/`) |
| Tabelas / views / RPCs no schema remoto | 87 / 1 / 44 |
| Tabelas / RPCs referenciadas diretamente no TypeScript | 58 / 31 |
| Secrets remotos | 49 nomes |
| Linhas TS em cópias redundantes | ≈10.777 (27,8% do TS) |
| Migrations locais reconhecidas no histórico remoto | **0 de 44** |
| Migrations só no remoto | 5 |

**Conclusões que mudam a decisão:**

1. `user-api` é a API comercial mais completa e recente (29 rotas, v62). É a
   fonte de verdade funcional; as alternativas (`user-api-v1-5`, `user-api-test`)
   não têm paridade e não devem substituí-la ainda.
2. O produto atual diferencia-se em quatro fluxos: assinatura de orçamento,
   follow-ups, orçamento por planta e Remodel Studio. Estes são o núcleo a
   preservar; os utilitários de pagamento/admin são mais antigos.
3. A coordenação é feita sobretudo por **Postgres + RPCs atómicos** e por
   webhooks de fornecedores. Há duas chamadas HTTP diretas entre funções:
   `nylas-webhook → process-email-ai` e `user-api-v1-5 → sendgrid`.
4. O código local **não reconstrói** o banco remoto: o histórico de migrations
   está totalmente divergente e 41 das 87 tabelas nunca são nomeadas localmente.
5. Há riscos críticos ativos, incluindo uma escalada de qualquer conta
   autenticada até à service role key. Isto é mais urgente do que apagar código
   duplicado.

## 2. O que este app faz

| Domínio | O que resolve | Funções principais |
|---|---|---|
| **Conta e sessão** | Registo, login, Google, OTP de registo, recuperação/reset de password, perfil, listagem de faturas, sessão Bearer e rate-limit | `user-api`, variantes `user-api-v1-5`/`user-api-test` |
| **Créditos e assinaturas** | Pacotes de créditos, cupões, trials, checkout Stripe, ativação de pagamentos, créditos por ação, carteiras e limites de plano | `user-api`, `create-stripe-checkout`, `verify-stripe-payment`, `stripe-webhook`, `expire-trials` |
| **Marketing de afiliados** | Influencers e managers, atribuição de vendas, cupões, comissões bloqueadas/desbloqueadas e onboarding de payouts | `user-api`, `mock-stripe`, `unlock-commissions`, `stripe-connect` |
| **Orçamentos e documentos** | Envio de orçamentos/faturas por email, templates, ligação de assinatura, PDF assinado, follow-ups e notificações | `user-api`, `ai-chat`, `estimate-esign`, `process-estimate-followups` |
| **IA de orçamentação** | Upload de planta para S3, orçamento por IA num worker FastAPI, crédito atómico, ledger e refund | `blueprint-estimate` |
| **Remodel Studio** | Análise de fotografias, geração de layouts/imagens, perguntas, fornecedores, projetos e jobs assíncronos | `constil-remodel` |
| **Email transacional e inteligência** | Templates SendGrid, eventos de entrega, respostas inbound, classificação/extração de emails, fila de revisão | `sendgrid`, `sendgrid-webhook`, `sendgrid-inbound`, `nylas-webhook`, `process-email-ai` |
| **CRM e aquisição** | Formulários do site, contactos, sincronização com GoHighLevel, eventos Meta CAPI, pedidos de suporte | `contact-form*`, `ghl-webhook`, `sync-contact-to-ghl`, `retry-pending-ghl-sync`, `reconcile-ghl-contacts`, `meta-capi`, `submit-support-query` |
| **Administração** | Criar utilizadores, atribuir papéis, reset de password, promoção a admin e entrega de segredos | `create-user`, `admin-reset-password`, `promote-to-admin`, `reveal-service-key` |

O objetivo de negócio é portanto: **levar um cliente de um lead/planta a um
orçamento, obter assinatura e cobrar** (planos com créditos/assinaturas e, em
paralelo, comissões de afiliados), com AIs a reduzir o trabalho de orçamentação
e follow-up automático a reduzir o abandono.

## 3. Arquitetura e ligações

### 3.1 Camadas

1. **Entrada:** app/backoffice (não versionado), página pública de assinatura,
   cron/agendadores (não versionados), Stripe, SendGrid, Nylas, IMAP, GHL, Meta
   e um Database Webhook sobre `contact_messages` (inferido do formato do payload).
2. **Edge Functions (Deno/TypeScript):** 33 funções ACTIVE, agrupadas em seis
   famílias: Núcleo comercial (3), Documentos & IA (6), Email & eventos (5),
   Pagamentos & comissões (7), CRM/leads/suporte (8), Administração (4).
3. **Dados:** Supabase Postgres (87 tabelas, 1 view, 44 RPCs), Supabase Auth,
   Supabase Storage (`estimate-documents`, `remodel-studio-assets`) e AWS S3.
4. **Serviços externos:** Stripe (Checkout/Billing/Connect), SendGrid (mail,
   Event Webhook, Inbound Parse), Nylas (legado), IMAP, GoHighLevel, Meta Graph,
   Fireworks, OpenAI, Apify, Frankfurter e o worker FastAPI de plantas.

### 3.2 Como as peças comunicam

- **Dados e coordenação:** o caminho principal é o Postgres. Tabelas de estado
  (ex.: `estimate_followups`, `email_dispatch_logs`, `estimate_signing_requests`,
  `pdf_jobs`) e RPCs atómicos fazem o locking, idempotência e transições:
  `reserve_email_dispatch_atomic`, `claim_due_followups_atomic`,
  `complete_followup_dispatch_atomic`, `claim_estimate_signing_submission_atomic`,
  `complete_estimate_signing_submission_atomic`, `start_pdf_estimation_atomic`,
  `refund_pdf_estimation_atomic`, e o conjunto `remodel_*_job_atomic`.
- **Webhooks de entrada:** Stripe → `stripe-webhook` (legado) ou rota
  `/stripe-webhook` de `user-api-v1-5`; SendGrid Event → `sendgrid-webhook`;
  SendGrid Inbound → `sendgrid-inbound`; Nylas → `nylas-webhook`;
  GHL → `ghl-webhook`; Meta é saída de `meta-capi`.
- **Chamadas HTTP diretas entre Edge Functions (só duas):**
  - `nylas-webhook` insere `raw_emails` e chama
    `POST /functions/v1/process-email-ai` com a service role key
    ([nylas-webhook/index.ts:196](supabase/functions/nylas-webhook/index.ts#L196)).
  - `user-api-v1-5` delega o envio de OTP, boas-vindas e reset à função
    `sendgrid` via HTTP, sem credenciais
    ([sendgrid-client.ts:57](supabase/functions/user-api-v1-5/_lib/sendgrid-client.ts#L57)).
    Isto impede desligar `sendgrid` sem atualizar a v1-5.
- **Caminhos alternativos:** o `ai-chat` responde 410 às ações `nylas-*` e diz
  que a integração Nylas foi retirada; `user-api-v1-5` e `user-api-test`
  reimplementam rotas do `user-api`; existem ainda endpoints Stripe antigos e
  o `mock-stripe`. O tráfego real é a única forma de saber quem ainda ganha.
- **Cron:** não há definição de cron no repositório. Pelos nomes e pela lógica,
  são jobs `expire-trials`, `unlock-commissions`, `process-estimate-followups`,
  `retry-pending-ghl-sync`, `reconcile-ghl-contacts` e possivelmente
  `process-email-ai` (mas o chamador confirmado deste é o Nylas). Tratar como
  **inferido** até ver a configuração na dashboard.

### 3.3 Catálogo por família

| Família | Funções ACTIVE | Papel |
|---|---|---|
| **Núcleo comercial** (3) | `user-api`, `user-api-v1-5`, `user-api-test` | Conta, perfil, pacotes, créditos, trials, checkout/verificação, emails de orçamento/fatura e follow-ups |
| **Documentos & IA** (6) | `ai-chat`, `estimate-esign`, `process-estimate-followups`, `blueprint-estimate`, `constil-remodel`, `process-email-ai` | Chat/aplicação de IA, assinatura eletrónica, follow-up, orçamento por planta, Remodel Studio e classificação de emails |
| **Email & eventos** (5) | `sendgrid`, `sendgrid-inbound`, `sendgrid-webhook`, `nylas-webhook`, `send-email` | Envio direto/templates, eventos de entrega, respostas inbound, legado Nylas e envio mínimo de teste |
| **Pagamentos & comissões** (7) | `create-stripe-checkout`, `verify-stripe-payment`, `stripe-webhook`, `stripe-connect`, `mock-stripe`, `expire-trials`, `unlock-commissions` | Checkout/ativação legados, webhook Stripe, Connect, simulador, expiração de trials e libertação de comissões |
| **CRM, leads & suporte** (8) | `contact-form`, `contact-form-1`, `ghl-webhook`, `sync-contact-to-ghl`, `retry-pending-ghl-sync`, `reconcile-ghl-contacts`, `meta-capi`, `submit-support-query` | Formulários, GHL nos dois sentidos, Meta CAPI e pedidos de apoio |
| **Administração** (4) | `create-user`, `admin-reset-password`, `promote-to-admin`, `reveal-service-key` | Criação/gestão de utilizadores, papéis e devolução de segredos |

## 4. Os nove fluxos

### 4.1 Acesso, sessão e conta

`user-api` recebe `/register`, `/login`, `/google`, `/send-signup-otp`,
`/forgot-password`, `/verify-otp`, `/reset-password` e `/auth/...`. Usa o
Supabase Auth e envia OTP/boas-vindas via SendGrid. Depois da autenticação,
valida o Bearer com `auth.getClaims`, aplica rate-limit por `userId` na tabela
`rate_limits` e serve perfil, créditos, faturas, etc. `user-api-v1-5` e
`user-api-test` reimplementam parte disto: a v1-5 delega emails de autenticação
à função `sendgrid`; a `user-api-test` tem ainda os endpoints `sendgrid/*`
públicos. O `user-api` é o contrato atual.

### 4.2 Créditos, checkout e comissões

`GET /packages` lê `credit_packages`. O checkout resolve cupão/atribuição e cria
uma Stripe Checkout Session, inserindo `payment_transactions` pendente. O
regresso do Stripe chama `verify-payment`; o retorno é confrontado com
`payment_status=paid`. A lógica `processSuccessfulPayment` grava
`subscriptions`, `user_credits`, `user_credit_wallets`, `credit_transactions`,
`sales`, `user_attributions`, `coupons` e `commissions`. O webhook Stripe
executa um caminho equivalente (`invoice.paid`, `subscription.deleted`,
`payment_failed`). `expire-trials` fecha trials vencidos; `unlock-commissions`
passa comissões de `locked` a `unlocked`; `stripe-connect` gere onboarding de
payouts. `mock-stripe` é um simulador perigoso (ver secção 6).

### 4.3 Orçamento por planta

`blueprint-estimate` recebe `create-upload-url`, devolve um URL S3 pré-assinado
e recebe o upload da planta. `start-estimate` valida saldo e chama
`start_pdf_estimation_atomic`, que cria `pdf_jobs`, idempotência e o ledger de
créditos numa transação. Depois faz dispatch ao worker FastAPI com
`FASTAPI_URL`/`FASTAPI_SHARED_SECRET`. `get-job-status` lê o estado;
`reconcile/fence-or-cancel` e `refund_pdf_estimation_atomic` protegem em erro.
É este o domínio das migrations remotas de 2026-10-07 (idempotência + ledger).

### 4.4 IA sobre orçamentos e Remodel Studio

No `ai-chat`, o backoffice envia `action=chat|apply|history` com
`estimate_page_id`. A posse é validada através de `ai_estimate_results` →
`ai_estimates`; o chat chama Fireworks, o `apply` usa
`merge_estimate_page_fields` com o cliente do utilizador e o histórico fica em
`ai_estimate_chatbot`. As ações `send-email*` preparam o envio transacional e o
link de assinatura. Em paralelo, `constil-remodel` exige JWT e executa os
pedidos `analyze/layout/image/suppliers/...` como jobs assíncronos com tabelas
`remodel_*`, RPCs atómicos, OpenAI, Apify, Frankfurter e Storage próprio.
**São produtos diferentes, não cópias.**

### 4.5 Enviar, assinar e arquivar orçamento

O owner chama `user-api /template/send-estimate` ou `ai-chat action=send-email`.
A função valida posse/estado, reserva o dispatch com
`reserve_email_dispatch_atomic`, prepara a sessão de assinatura com
`estimateSigningCore`, gera o PDF e envia o link por SendGrid. O cliente abre
o link e chama `estimate-esign`: `review`, `download-sent-pdf`,
`submit-signature`, etc. A submissão é reivindicada e concluída por RPCs
atómicos (`claim_estimate_signing_submission_atomic`,
`complete_estimate_signing_submission_atomic`); o PDF assinado fica no bucket
`estimate-documents` e a notificação ao owner é enfileirada em
`estimate_owner_notifications`. O owner consulta com `owner-list-signed` /
`owner-download-signed-pdf`; `process-estimate-followups` reenvia notificações
pendentes e `sendgrid-webhook` atualiza o estado de entrega.

### 4.6 Follow-ups, respostas e eventos

O cron (ou chamada com `x-cron-secret`/service role) invoca
`process-estimate-followups`. Se o gate `AUTOMATION_LIVE_SENDING_ENABLED=true`
e os três campos globais em `email_automation_settings` (`live_sending_enabled`,
`estimate_followups_enabled`, `inbound_reply_verified`) não estiverem ativos,
devolve apenas contagem de due (`dry_run`). Ativo, usa
`claim_due_followups_atomic`, envia por SendGrid e fecha a transição com
`complete_followup_dispatch_atomic`.

As respostas podem entrar por três caminhos:

1. **SendGrid Inbound Parse** → `sendgrid-inbound`: Basic Auth + token assinado
   na Reply-To, claim de evento e
   `record_sendgrid_inbound_reply_atomic` (atualiza `raw_emails`, follow-up,
   logs). Hoje devolve 500 por configuração incompleta e o gateway exige JWT.
2. **IMAP pull** dentro do próprio worker (`FOLLOWUP_IMAP_USER/PASSWORD`), que
   marca respostas mesmo sem Inbound Parse. Sem `SENDGRID_INBOUND_DOMAIN` e
   HMAC, a Reply-To cai para esta inbox.
3. **Nylas webhook legado**: marca follow-ups `replied` por igualdade de
   remetente, insere `raw_emails` e chama `process-email-ai`; o próprio
   `ai-chat` diz que Nylas foi retirado e a verificação de assinatura falha
   aberta.

Os eventos de entrega (`processed`, `delivered`, `deferred`, `bounce`,
`dropped`, etc.) entram por `sendgrid-webhook`: valida a assinatura ECDSA,
reclama o evento e aplica via `apply_sendgrid_event_atomic` aos dispatch logs.

### 4.7 Email intelligence

`process-email-ai` lê `raw_emails` com `status=pending_ai`, chama Fireworks,
escreve `email_classifications`, `extracted_fields` e `review_queue`, e fecha
o status. O `nylas-webhook` chama-o por HTTP; o `sendgrid-inbound` moderno pode
abastecer `raw_emails` via RPC. Os RPCs `approve_review_queue_item` /
`reject_review_queue_item` existem, mas não são chamados por nenhuma Edge
Function — só pelo frontend ou estão adormecidos. Confirmar tráfego antes de
decidir; se o Nylas cair, este pipeline pode ficar órfão.

### 4.8 Leads, CRM e suporte

O site chama `contact-form` ou `contact-form-1`; ambas inserem em
`contact_messages` e enviam alerta por SendGrid. A `-1` é mais recente e tem
validação/service role. Um Database Webhook (inferido) chama
`sync-contact-to-ghl`, que envia para um webhook GHL hardcoded e atualiza
`ghl_synced/attempts`; `retry-pending-ghl-sync` repete até 5 tentativas. No
sentido inverso, `ghl-webhook` recebe eventos GHL autenticados e atualiza
`ghl_contacts`/`profiles`; `reconcile-ghl-contacts` consulta a API GHL a partir
de profiles não sincronizados. `meta-capi` aplica um rate-limit em Postgres via
RPC e envia eventos para o Graph API. `submit-support-query` grava em
`support_queries`.

### 4.9 Administração

`create-user` (admin/manager) usa Supabase Auth Admin para criar o utilizador,
insere `user_roles` e a relação `manager_influencers`. `admin-reset-password`
verifica `has_role(admin)` e usa `auth.admin.updateUserById`. Em contraste,
`promote-to-admin` promove o próprio chamador sem checagem de papel e
`reveal-service-key` devolve a `SUPABASE_SERVICE_ROLE_KEY` a qualquer admin.
Esta é a cadeia crítica descrita abaixo.

## 5. Decisão: o que pode e o que não pode ser descartado

### 5.1 Critério

Uma função ACTIVE só é descartável se: **(a)** não tem chamadores no frontend,
webhooks, cron ou RPC; **(b)** existe substituto equivalente; **(c)** o
substituto já cobre o mesmo caso e os dados necessários; **(d)** houve
observação de tráfego. O repositório não contém frontend nem logs de invocação;
por isso só as pastas não publicadas podem ser removidas **já**. Para as funções
ACTIVE, a decisão é uma condição a confirmar, não uma ordem de `delete`.

### 5.2 Desativar já (8) — risco ativo, não apenas redundância

| Função | Porquê |
|---|---|
| `promote-to-admin` | Qualquer sessão autenticada promove-se a admin ([linhas 45–65](supabase/functions/promote-to-admin/index.ts#L45)) |
| `reveal-service-key` | Devolve a service role key ao admin ([linha 54](supabase/functions/reveal-service-key/index.ts#L54)); a chave tem de ser rodada |
| `mock-stripe` | Créditos sem pagamento, por qualquer utilizador autenticado ([linhas 190–226](supabase/functions/mock-stripe/index.ts#L190)) |
| `stripe-webhook` | Sem `STRIPE_WEBHOOK_SECRET` aceita JSON sem assinatura ([linhas 36–50](supabase/functions/stripe-webhook/index.ts#L36)) |
| `user-api-test` | Duplicado antigo **e** `sendgrid/*` público; relay de email ([linha 1835](supabase/functions/user-api-test/index.ts#L1835), auth só na 2358) |
| `sendgrid` | 15 rotas públicas sem auth; **mas** a v1-5 usa-o para OTP/welcome/reset — autenticar e atualizar o cliente antes de apagar |
| `send-email` | Relay mínimo sem auth; remetente Gmail pessoal hardcoded ([linha 38](supabase/functions/send-email/index.ts#L38)) |
| `nylas-webhook` | Verificação de assinatura falha aberta ([linhas 75–82](supabase/functions/nylas-webhook/index.ts#L75)); integração declarada retirada |

### 5.3 Corrigir já (1)

| Função | O que está errado |
|---|---|
| `sendgrid-inbound` | Exige `SENDGRID_INBOUND_BASIC_USER`, `_BASIC_PASS` e `_HMAC_SECRET` ([linhas 60–66](supabase/functions/sendgrid-inbound/index.ts#L60)); os três faltam nos secrets remotos e o gateway está `verify_jwt=true`. Devolve 500 antes de processar. Não descartar: é o caminho moderno de respostas; corrigir config/testar. |

### 5.4 Consolidar e retirar depois (3)

| Função | Substituto / condição |
|---|---|
| `contact-form` | `contact-form-1` é mais recente e tem validação/service role. Confirmar o URL usado no site, migrar e remover. |
| `create-stripe-checkout` | `user-api /create-checkout` (e handler v1-5) cobre o fluxo. Confirmar o endpoint chamado pelo frontend e migrar. |
| `verify-stripe-payment` | `user-api /verify-payment` e o webhook fazem o mesmo; comparar idempotência antes de eliminar. |

Também são candidatos a consolidar, mas não estão nesta contagem porque a
função não pode ser simplesmente apagada: `sync-contact-to-ghl` e
`retry-pending-ghl-sync` repetem o mapeamento para o GHL; extrair um cliente
comum e proteger com segredo de cron.

### 5.5 Validar uso antes de decidir (2)

| Função | Dúvida a esclarecer |
|---|---|
| `process-email-ai` | Só tem chamador confirmado `nylas-webhook` (via HTTP). `verify_jwt=true`; o `ai-chat` diz que Nylas foi retirado. Confirmar se o inbound atual ou o frontend o acionam. |
| `user-api-v1-5` | ACTIVE v40, 25 rotas, 7 rotas em falta, `_lib/types.ts` inexistente em 23 imports. Decidir entre completar a migração (incluindo autenticar `sendgrid`) ou arquivar; não apagar sem redirecionar os clientes de `start-free`, `check-free-eligibility` e `stripe-webhook`. |

### 5.6 Manter — não descartar (19)

`user-api`, `ai-chat`, `estimate-esign`, `process-estimate-followups`,
`blueprint-estimate`, `constil-remodel`, `sendgrid-webhook`,
`contact-form-1`, `ghl-webhook`, `reconcile-ghl-contacts`,
`retry-pending-ghl-sync`, `sync-contact-to-ghl`, `meta-capi`, `stripe-connect`,
`expire-trials`, `unlock-commissions`, `create-user`, `admin-reset-password`,
`submit-support-query`.

Alguns têm achados de segurança (ex.: os horizontes GHL sem auth) — mantém-se a
função e corrige-se o acesso; “manter” não significa “está bem”.

### 5.7 Pode remover já do repositório (não está publicado)

- `supabase/functions/auth/` — 9 ficheiros, cópia não publicada.
- `supabase/functions/auth-api/` — 9 ficheiros, cópia gémea não publicada.
- `supabase/functions/auth/files.zip` e `auth-api/files.zip` — arquivo antigo
  dos 7 módulos; nenhum conteúdo coincide com o código atual.
- `@sendgrid/mail` em `package.json` — nenhum `.ts` o importa (o envio é por
  `fetch`/wrappers). Remover também o lock associado, se não houver tooling Node.
- `test-env.ts`, `test-env-simple.ts`, `teste.ts` — rascunhos de raiz, não testes.

Antes de remover as pastas: o `deno.json` aponta `dev`/`start` para
`supabase/functions/auth-api/index.ts`; atualizar ou retirar essas tarefas.

### 5.8 Falsos positivos de redundância — não apagar

- `ghl-webhook` (GHL → Supabase), `sync-contact-to-ghl` (Supabase → GHL por
  webhook), `retry-pending-ghl-sync` (retry do anterior) e
  `reconcile-ghl-contacts` (reconciliação via API) parecem quatro cópias do
  mesmo tema, mas cobrem sentidos e gatilhos diferentes. Partilham cliente, não
  se substituem.
- `stripe-webhook` e `verify-stripe-payment` têm de facto sobreposição de
  efeitos, mas servem chamadas diferentes (webhook assíncrono vs retorno do
  cliente). Consolidar exige desenhar um só caminho idempotente.
- `estimate-esign` (página pública/ações de assinatura) e
  `process-estimate-followups` (worker de email/notificações) cooperam no mesmo
  fluxo, mas não são duplicados.
- `sendgrid-webhook` (eventos de entrega) ≠ `sendgrid-inbound` (respostas).
- `ai-chat` (conversa sobre orçamentos) ≠ `constil-remodel` (geração de
  remodelações); tabelas e modelos diferentes.
- `expire-trials`, `unlock-commissions` e `retry-pending-ghl-sync` são jobs
  distintos.
- `submit-support-query` grava em `support_queries`; os contact forms gravam
  em `contact_messages`. Não são duplicados.

### 5.9 Dívida técnica real: cópias de código, não funções

Os núcleos `emailAutomationCore.ts` (6 cópias), `estimateSigningCore.ts`
(4 cópias) e os módulos `auth`/`auth-api` (7 ficheiros iguais) representam
**≈10.777 linhas excedentes, 27,8% do TypeScript**. `user-api-test` também
embute 15 funções idênticas do SendGrid (252 linhas) e `sendgrid` duplica 14
rotas `sendgrid/*` do `user-api-test`. Isto não é resolvido com `rm`: primeiro
extrair para `supabase/functions/_shared/`, atualizar imports e só depois
remover cópias. Detalhe completo em
[RELATORIO_REDUNDANCIAS.md](RELATORIO_REDUNDANCIAS.md).

## 6. Achados críticos de segurança

> Obtidos por leitura do código e pelos metadados remotos. **Não** executei
> exploits, não li dados de utilizadores, não alterei o remoto. Antes de mexer
> nas funções, confirmar os logs de acesso e rodar os segredos afetados.

1. **Escalada de qualquer conta autenticada até à service role key.**
   `promote-to-admin` usa o `sub` do próprio token e atualiza
   `user_roles.role=admin`; não existe verificação de admin
   ([promote-to-admin/index.ts:45–65](supabase/functions/promote-to-admin/index.ts#L45)).
   `reveal-service-key` devolve `SUPABASE_SERVICE_ROLE_KEY` a quem tiver
   `has_role(admin)` ([reveal-service-key/index.ts:54](supabase/functions/reveal-service-key/index.ts#L54)).
   Ambas ACTIVE. **Ação:** desativar ambas já, rodar a service role key,
   verificar logs de acesso e outros segredos alcançáveis.
2. **Créditos sem pagamento com `mock-stripe`.** Qualquer utilizador
   autenticado cria um `payment_intent` e `confirm-payment` marca a sua própria
   transação como paga e credita sem confirmação real
   ([mock-stripe/index.ts:108](supabase/functions/mock-stripe/index.ts#L108),
   [190–226](supabase/functions/mock-stripe/index.ts#L190)). O `extrutura.md`
   já pedia desativar em produção; continua ACTIVE.
3. **`stripe-webhook` aceita eventos sem assinatura.** Sem
   `STRIPE_WEBHOOK_SECRET` faz `event = JSON.parse(body)` e não valida
   `stripe-signature` ([stripe-webhook/index.ts:36–50](supabase/functions/stripe-webhook/index.ts#L36)).
   O secret não existe nos 49 secrets remotos; a função está ACTIVE e
   `verify_jwt=false`. Um `invoice.paid` forjado pode conceder
   créditos/subscrições/comissões. O handler da v1-5 exige assinatura, mas
   também não tem secret (devolve 400).
4. **Relays de email públicos.** `user-api-test` marca `sendgrid/*` como
   públicos (auth só depois da linha 2358) e aceita `to`, `subject`, `html`,
   `cc`, `bcc`; `sendgrid` e `send-email` não leem `Authorization` e estão
   `verify_jwt=false`. Risco de spam/phishing com o domínio verificado da
   CONSTIL. `sendgrid` também é usado pela v1-5 — autenticar e atualizar o
   cliente, não apagar sem plano.
5. **Nylas falha aberta.** `nylas-webhook` faz `console.warn(...Bypassing for
   debugging)` e continua quando a assinatura é inválida (o `return 401` está
   comentado, [linhas 75–82](supabase/functions/nylas-webhook/index.ts#L75));
   há ainda um segredo literal de fallback (linha 54). Pode alterar
   follow-ups por igualdade de remetente, inserir `raw_emails` e buscar dados à
   API Nylas. Rodar/remover o fallback e desativar.
6. **Background sem auth própria.** `sync-contact-to-ghl`,
   `retry-pending-ghl-sync` e `reconcile-ghl-contacts` estão `verify_jwt=false`
   e não leem `Authorization` nem validam segredo. `expire-trials` e
   `unlock-commissions` têm `verify_jwt=true`, mas nenhuma verificação de role.
   Proteger com segredo de cron e restringir a service role.
7. **Inbound e secrets em falta.** `sendgrid-inbound` exige três secrets que
   não existem e o gateway está `verify_jwt=true`: está inoperante. Em
   consequência, o Reply-To assinado não é usado; o código cai para IMAP.
   `STRIPE_WEBHOOK_SECRET` também falta. Confirmar os restantes nomes usados
   com fallback (`OPENAI_API_KEY` → `REMODEL_OPENAI_API_KEY`, etc.).

## 7. Schema remoto, migrations e ambiente

- **Funções:** o remoto tem 33 ACTIVE; todas com conteúdo igual ao local
  (comparação após CRLF→LF). As pastas `auth/` e `auth-api/` não existem no
  remoto: são as únicas não publicadas. O `config.toml` local só menciona
  `auth-api`; não representa o estado remoto. As flags `verify_jwt` relevantes
  estão no [mapa interativo](MAPA_ARQUITETURA_INTERATIVO.html).
- **Migrations:** `supabase migration list --linked` mostra 0 das 44 locais
  aplicadas e 5 só no remoto. `supabase migration fetch --linked` trouxe:
  `20240505000000_add_chatbot_table.sql`,
  `20260505150752_fix_chatbot_permissions.sql`,
  `20260723144000_email_intelligence_schema.sql`,
  `20260723145000_reminder_rules.sql`,
  `20261007230000_secure_blueprint_estimate_idempotency.sql`.
- **Consequência:** o schema remoto (`gen types --linked`: 87 tabelas, 1 view,
  44 RPCs) inclui 41 tabelas que nunca são nomeadas nas migrations locais
  (todo o `remodel_*`, follow-ups, email intelligence, ledger de PDF, etc.).
  Uma migration local cria `admin_requests`, que não existe no schema remoto.
  **Não aplicar migrations locais em produção sem baseline/diff.** O histórico
  local pode representar outro ambiente; o remoto é a verdade operacional.
- **Cobertura estática:** 58/87 tabelas e 31/44 RPCs são referenciadas
  diretamente no TypeScript. As 29 tabelas restantes (ex.: `products`, `taxes`,
  `invoice_items`, `estimate_items`, `estimate_pdfs`, `invoice_pdfs`,
  `payout_requests`, `tasks`, `pdf_job_idempotency`,
  `pdf_job_accounting_ledger`) podem ser usadas pelo frontend via PostgREST/RLS
  ou por triggers/RPCs. **Nenhuma remoção de schema deve ser feita com base
  neste relatório.**
- **Secrets:** 49 nomes remotos. Variáveis que o código pede e não estão na
  lista: `STRIPE_WEBHOOK_SECRET`; `SENDGRID_INBOUND_BASIC_USER`,
  `SENDGRID_INBOUND_BASIC_PASS`, `SENDGRID_INBOUND_HMAC_SECRET`,
  `SENDGRID_INBOUND_DOMAIN`; mais nomes com fallback/opcionais
  (`SENDGRID_EVENT_MAX_AGE_SECONDS`, `OPENAI_API_KEY`, `APIFY_TOKEN`,
  `FASTAPI_AUTH_TOKEN`, `REMODEL_IMAGE_MODEL`, `VITE_AWS_*`, etc.). Alguns têm
  default no código ou alias (`REMODEL_OPENAI_API_KEY`, `REMODEL_APIFY_TOKEN`,
  `FASTAPI_SHARED_SECRET` existem); a lista completa e o cruzamento estão na aba
  Achados do mapa interativo.
- **Cron/Database Webhooks:** não estão versionados; a ligação
  `sync-contact-to-ghl` a um Database Webhook é inferida pelo payload
  `type=INSERT`/`record`. Confirmar na dashboard antes de tratar gatilhos como
  factos.

## 8. Plano priorizado

### P0 — hoje

1. Desativar `promote-to-admin` e `reveal-service-key`; rodar a service role
   key do Supabase (e quaisquer segredos alcançáveis pelos logs). Rever logs de
   acesso das duas funções.
2. Desativar `mock-stripe` e `nylas-webhook`; desativar `stripe-webhook` legado
   ou configurar `STRIPE_WEBHOOK_SECRET` e redirecionar para o handler seguro.
3. Fechar os relays: `send-email`; `user-api-test` (ou pelo menos os endpoints
   `sendgrid/*`); `sendgrid` (autenticar e atualizar o cliente da v1-5 primeiro).
4. Configurar/validar `sendgrid-inbound` (`verify_jwt=false` na config de deploy
   + 3 secrets) ou aceitar explicitamente que o reply tracking é só via IMAP.
5. Rodar a URL/segredo GHL hardcoded e remover do código.

### P1 — esta semana

6. Extrair `emailAutomationCore.ts` e `estimateSigningCore.ts` para
   `_shared/`; atualizar 6+4 imports; correr testes/type-check. Isto reduz
   ~8.000 linhas duplicadas e evita correções que só chegam a uma função.
7. Decidir a API canónica: recomendado completar `user-api-v1-5` (criar
   `_lib/types.ts`, portar as 7 rotas de email, autenticar o cliente sendgrid e
   testar no remoto). Só então retirar `user-api` / `user-api-test`. Se não for
   para completar, arquivar a v1-5 em vez de a deixar como terceira API.
8. Fazer baseline das migrations: `db pull`/comparar schema, criar uma migration
   nova para o que se alterar (policies `pdf_jobs`, etc.). Nunca editar as 44
   já existentes em produção.
9. Proteger os jobs/background sem auth (`sync-contact-to-ghl`,
   `retry-pending-ghl-sync`, `reconcile-ghl-contacts`, `expire-trials`,
   `unlock-commissions`) com segredo de cron/ role check.

### P2 — depois

10. Consolidar `contact-form` → `contact-form-1`; os três fluxos Stripe
    alternativos; o cliente GHL duplicado; `process-email-ai`/Nylas conforme
    tráfego.
11. Remover `auth/`, `auth-api/`, os dois `files.zip` e atualizar `deno.json`.
12. Limpeza de boilerplate: 28 `corsHeaders` locais, 15 `json`, 22 `fetch` de
    SendGrid em 16 ficheiros, versões diferentes de `deno.land/std` (0.168/0.177/
    0.190/0.224) e `@supabase/supabase-js`. Consolidar em `_shared/` e fixar
    versões.
13. Substituir rascunhos de raiz por testes reais (Deno tests) e documentar o
    contrato das funções.

## 9. Checklist para cada descarte futuro

- [ ] A função está ACTIVE no remoto? (comparar `functions list`)
- [ ] Quem a chama: frontend, webhook, cron, outra função, RPC?
- [ ] Que tabelas/estados dependem dela (FKs, triggers, policies)?
- [ ] O substituto cobre todas as rotas/ações e efeitos laterais?
- [ ] O novo caminho é idempotente e tem os mesmos RPCs atómicos?
- [ ] Segredos/URLs de webhook foram reapontados e testados?
- [ ] Há plano de rollback e observação de logs após a mudança?

## 10. Metodologia e limites

**Feito:** descarreguei as 33 funções remotas com
`supabase functions download --use-api` para um projeto isolado e comparei
hash/conteúdo com o local; li versão, data e `verify_jwt` de
`supabase functions list --output-format json`; obtive tabelas/views/RPCs com
`supabase gen types typescript --linked` (174 KB); comparei secrets por nome
(nunca valores); inventariei imports, rotas/ações, `.from()`, `.rpc()`, buckets,
hosts e `Deno.env.get()` por pasta; revisei manualmente os fluxos críticos;
comparei o histórico com `migration list --linked` e `migration fetch --linked`.
Testei o HTML num Chrome headless via CDP (20 nós, 33 cartões, filtros, drawer,
9 fluxos, 33 decisões, mobile sem overflow, zero erros JS).

**Limites:** o frontend, logs/analytics, linhas de tabelas, configuração de
cron e policies/grants não fazem parte deste levantamento. “ACTIVE” não prova
tráfego. O classificador de envs é estático e pode falhar leituras dinâmicas
(ex.: IMAP usa `envGetter`). Não houve exploração de vulnerabilidades nem
alteração do remoto. Este relatório é base para decisão, não substitui uma
revisão de segurança dedicada.
