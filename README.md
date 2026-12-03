# luci-app-zerotier

Веб-панель ZeroTier для LuCI: состояние ноды, сети, пиры, join/leave и флаги
сетей — без консоли.

- **Нода** — статус сервиса, автозапуск, версия, online, UDP-порт, Node ID
  с кнопкой «Copy», кнопки Start / Stop / Restart / Enabled at boot.
- **Join a network** — ввод 16-символьного ID, проверка формата, запись в
  `/etc/config/zerotier` и мгновенный `zerotier-cli join`.
- **Networks** — имя, ID, статус (OK / REQUESTING_CONFIGURATION /
  ACCESS_DENIED …), выданные адреса и переключатели `allowManaged`,
  `allowGlobal`, `allowDefault`, `allowDNS`. Флаги применяются сразу
  (`zerotier-cli set`) и сохраняются в UCI, поэтому переживают рестарт.
  Кнопка Leave удаляет сеть и из демона, и из конфига.
- **Settings** — UDP-порт (по умолчанию 9993).
- **Peers** — адрес, роль (PLANET / MOON / LEAF), версия, задержка, путь.
- **Доступ к веб-интерфейсу через ZeroTier** — одна кнопка: создаёт правило
  фаервола `Allow-LuCI-ZeroTier` (TCP 80 и 443 на интерфейсе `zt*`), применяет
  его через `/etc/init.d/firewall reload` и показывает адрес вида
  `http://10.x.x.x/`, по которому LuCI открывается из ZeroTier-сети.
  Повторное нажатие правило удаляет. uhttpd в OpenWrt и так слушает
  `0.0.0.0:80/443`, поэтому больше ничего настраивать не нужно.
- **Роутер как полноправный участник сети** — одна кнопка, чтобы устройства из
  LAN ходили в ZeroTier без клиента на каждом из них: зона фаервола `zt*`
  (input/output/forward ACCEPT, masquerade, MSS-clamp) и форвардинг
  LAN ↔ ZeroTier; у подключённых сетей включается `allow_managed`.
  Подробности — ниже.
- Автообновление статуса и сетей каждые 5 секунд, без перезагрузки страницы.

## Установка (OpenWrt 25.12 / apk)

```sh
cp luci-app-zerotier.rsa.pub /etc/apk/keys/
apk add --allow-untrusted luci-app-zerotier-2026.12.03-r1.apk
```

## Установка (OpenWrt 24.10 и старше / opkg)

```sh
opkg install luci-app-zerotier_2026.12.03-r1_all.ipk
```

После установки: **VPN → ZeroTier**. Пакет `zerotier` ставится как зависимость
(если его нет — `opkg update && opkg install zerotier`).

## Как это работает

Источник правды — `/etc/config/zerotier`:

```
config zerotier 'global'
	option enabled '1'
	option port '9993'

config network 'home'
	option id '8056c2e21c000001'
	option allow_managed '1'
	option allow_global '0'
	option allow_default '0'
	option allow_dns '0'
```

Init-скрипт собирает `/var/lib/zerotier-one` из этого конфига при каждом
старте, поэтому панель пишет UCI (persist) и дублирует действие через
`zerotier-cli` (instant). Панель требует `luci-base` и `zerotier`, rpcd-ACL
разрешает только `zerotier-cli`, `/etc/init.d/zerotier`, `/etc/init.d/firewall`,
`uci` и `service list`.

## Роутер как шлюз LAN ↔ ZeroTier

![Режим «роутер — полноправный участник сети»](docs/zerotier-gateway.jpg)

Кнопка **«Включить»** в блоке «Роутер — полноправный участник сети» делает
роутер узлом, через который локальная сеть выходит в ZeroTier:

- создаёт зону фаервола `zerotier` с шаблоном `zt*` (input/output/forward
  `ACCEPT`, `masq`, `mtu_fix`) — LAN-клиенты NAT-ятся в адрес узла в ZeroTier;
- добавляет форвардинг `lan → zerotier` и `zerotier → lan`;
- у всех подключённых сетей включает `allow_managed`, чтобы роутер поставил
  маршруты, которые раздаёт контроллер;
- перезагружает firewall. Настройки сетей, порт и уже существующая зона
  (если её создали вручную) не ломаются.

После этого телефон, ТВ и ноутбук в LAN ходят на адреса ZeroTier (`10.x.x.x`)
без клиента: трафик идёт на шлюз по умолчанию, а роутер отправляет его в
туннель. Обратное направление, из ZeroTier в LAN, требует одного действия в
контроллере: добавьте managed-route на подсеть LAN через адрес этого роутера в
ZeroTier, например `192.168.1.0/24 via 10.147.20.5`. Панель показывает готовую
строку с вашими адресами. Узел всё равно должен быть авторизован в контроллере.

Кнопка **«Выключить»** убирает форвардинги, а зону удаляет только если её
создавала панель. Флаги сетей остаются как были — их можно менять в таблице
«Сети».

Проверено вживую на OpenWrt 24.10.5 (fw4): LAN-хост без клиента ZeroTier
пингует участников сети через роутер (2–4 мс); при выключенном режиме тот же
пинг не проходит. Обратное направление работает по managed-route из
контроллера.

Шаблон устройства `zt*` — синтаксис nftables/fw4 (OpenWrt 22.03 и новее).

## Сборка пакетов без SDK

```sh
python3 scripts/build-packages.py --version 2026.12.03-r1
```

Результат в `dist/`: `.ipk`, `.apk` и `luci-app-zerotier.rsa.pub`.
Ключ подписи создаётся при первой сборке в `keys/`; `dist/` и `keys/`
в `.gitignore`. Без `cryptography` (или с `--no-sign`) собирается
неподписанный apk для `apk add --allow-untrusted`.

Сборка через OpenWrt SDK/buildroot — обычный `Makefile` с `luci.mk`.

## Лицензия

Apache-2.0.
