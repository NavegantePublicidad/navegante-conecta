# navegante-conecta — contexto para agentes

Cerebro de mensajes de Navegante Publicidad para los "perritos" (demos usables). Un servicio, muchos clientes: cada cliente es un archivo en `src/clients/` y se conecta con un login de Facebook.

## Qué hace
- `/conectar/:slug` → botón "Continuar con Facebook" (Facebook Login for Business, config `META_LOGIN_CONFIG_ID`) → `/oauth/callback` guarda token de página + IG en Postgres y suscribe webhooks `messages`, `messaging_postbacks`.
- `/conectar/:slug/whatsapp` → QR de Evolution API para el número del cliente.
- `/webhooks/meta` (Messenger + Instagram), `/webhooks/evolution/:slug` (WhatsApp cliente), `/webhooks/wa` (respuestas del dueño vía WhatsApp Cloud · app Navegante Bot).
- `src/brain.js`: Claude (`ANTHROPIC_MODEL`) con tools `buscar_producto` (Google Sheet CSV, columnas Shopify), `agendar_cita`, `crear_pedido`, `escalar`. Historial por conversación en Postgres (últimos 20 mensajes).
- `src/report.js`: cron 20:00 hora del cliente → reporte al WhatsApp del dueño con la plantilla `reporte_diario` (es_MX, UTILITY, WABA de Navegante; {{6}} = liga al tablero con su clave). Si la plantilla no está APPROVED o falla, cae al texto libre (solo llega con ventana de 24 h abierta; si no, `reporte_fallido`). Probar: `GET /admin/report/:slug` (dry, clave oculta) y `?send=1` (envío real). El dueño responde `"<id> texto"` y el texto llega al cliente final; la conversación vuelve a modo bot.

## Reglas
1. Nunca inventar precios: si `buscar_producto` no regresa nada, el prompt obliga a escalar.
2. Solo se responde a quien escribe primero (ventana de 24 h de Meta). Nada de mensajes salientes a clientes finales fuera de una conversación, salvo las respuestas del dueño a un pendiente.
3. Un cliente nuevo = copiar `src/clients/midgard.js`, cambiar datos, registrar en `src/clients/index.js`. No tocar el cerebro.
4. Tokens de página viven en `channels.token`. No loguearlos.
5. Meta exige 200 en < 20 s: los webhooks responden primero y procesan después.
6. `/webhooks/evolution/:slug` exige apikey (header `apikey` o campo `apikey` del body, que es donde la manda Evolution 2.3.x) = `EVOLUTION_API_KEY` o token de la instancia del slug; si no, 403. Requiere `AUTHENTICATION_EXPOSE_IN_FETCH_INSTANCES=true` en Evolution (si no, el body llega sin apikey).

## Apps de Meta
- Navegante Conecta `1022901256793532` (Messenger/IG de clientes). Config de login `1124057303570099`. Verify token = `META_VERIFY_TOKEN`.
- Navegante Bot `2033937960582619` (WhatsApp Cloud de Navegante, para reportes al dueño). Su webhook de WhatsApp debe apuntar a `${PUBLIC_URL}/webhooks/wa`; la firma se valida con `META_BOT_APP_SECRET` (si falta, solo advierte en logs).

## Despliegue (EasyPanel, proyecto `n8n`)
- Servicio tipo Github: `NavegantePublicidad/navegante-conecta`, Dockerfile en raíz, puerto 8080.
- Postgres existente: crear base `conecta` (`CREATE DATABASE conecta;`) y poner `DATABASE_URL`.
- Evolution API como servicio aparte en el mismo proyecto (probado con Evolution v2.3.8; desde 2.3.x algunos remitentes llegan como `xxxx@lid` y `sendWa` manda ese jid completo), con `AUTHENTICATION_API_KEY` = `EVOLUTION_API_KEY`.
- Variables: ver `.env.example`.

## Tablero del dueño
- `GET /tablero/:slug?k=<dashboard_key>` sirve `public/tablero.html` con `window.STATS` (stats de 7 días sin pruebas + `cliente`, `conversaciones_recientes`, `racha_dias`). Clave inválida → 404 sin pistas.
- La clave vive en `clients.dashboard_key` (24 chars, se genera al registrar el cliente). Consultarla: `GET /admin/clients/:slug/key` con `ADMIN_TOKEN`. No pegarla en logs, commits ni reportes.
- En el HTML, todo texto de clientes se pinta con `textContent`. Vistas Reporte WhatsApp, PDF y Juego siguen en demo.

## Probar sin canales
`curl -X POST $PUBLIC_URL/admin/chat/midgard -H "authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" -d '{"user":"t1","text":"tienen llanta 90/90-18?"}'`

## Pendientes
- App Review de Navegante Conecta (`pages_messaging`, `instagram_manage_messages`, `pages_manage_metadata`) + verificación del negocio "IAs" (enviada 2026-11-06).
- `agendar_cita` hoy solo registra y avisa; integrar Google Calendar en fase 2.
- Comentarios públicos de FB/IG y reseñas de Google: fase 2.
