'use strict';
'require view';
'require fs';
'require dom';
'require uci';
'require ui';
'require poll';
'require rpc';

/*
 * ZeroTier control panel.
 *
 * State comes from two places:
 *   - procd/ubus "service" for the daemon state (running / enabled at boot);
 *   - `zerotier-cli -j <cmd>` for the live node (info, listnetworks, listpeers).
 * Anything that must survive a restart is written to /etc/config/zerotier:
 *   section "global"  -> enabled, port
 *   section "network" -> id, allow_managed, allow_global, allow_default, allow_dns
 * The init script rebuilds /var/lib/zerotier-one from that config on every
 * start, so UCI is the source of truth and the CLI is used for instant effect.
 */

const CLI = '/usr/bin/zerotier-cli';
const INIT = '/etc/init.d/zerotier';
const CONF = 'zerotier';

const callServiceList = rpc.declare({
	object: 'service',
	method: 'list',
	params: [ 'name' ],
	expect: { '': {} }
});

const NET_STATUS = {
	OK: 'good',
	REQUESTING_CONFIGURATION: 'warn',
	ACCESS_DENIED: 'bad',
	AUTHENTICATION_REQUIRED: 'bad',
	NOT_FOUND: 'bad',
	PORT_ERROR: 'bad',
	CLIENT_TOO_OLD: 'bad'
};

const FLAGS = [
	[ 'allow_managed', 'allowManaged', _('Managed IPs') ],
	[ 'allow_global', 'allowGlobal', _('Global IPs') ],
	[ 'allow_default', 'allowDefault', _('Default route') ],
	[ 'allow_dns', 'allowDNS', _('DNS') ]
];

/* ---------- small helpers ---------- */

function execOpts(cmd, args) {
	return fs.exec(cmd, args || []).catch(function (err) {
		return { code: -1, stdout: '', stderr: String((err && err.message) || err) };
	});
}

function cliJson(cmd, args) {
	return execOpts(CLI, [ '-j', cmd ].concat(args || [])).then(function (res) {
		var out = (res.stdout || '').trim();

		if (!out)
			return { ok: false, code: res.code, error: (res.stderr || '').trim(), data: null };

		try {
			return { ok: res.code === 0, code: res.code, error: '', data: JSON.parse(out) };
		}
		catch (e) {
			return { ok: false, code: res.code, error: out, data: null };
		}
	});
}

function cliRun(cmd, args) {
	return execOpts(CLI, [ cmd ].concat(args || [])).then(function (res) {
		res.message = ((res.stdout || '') + (res.stderr || '')).trim();
		res.ok = res.code === 0;
		return res;
	});
}

function notify(msg, type) {
	ui.addNotification(null, E('p', {}, msg), type || 'info');
}

function badge(text, kind) {
	return E('span', { class: 'zt-badge zt-' + (kind || 'muted') }, text);
}

function shortId(nwid) {
	return nwid ? nwid.substr(0, 10) : '—';
}

function formatLatency(ms) {
	return (typeof ms === 'number' && ms >= 0) ? ms + ' ms' : _('unknown');
}

function serviceStatus() {
	return L.resolveDefault(callServiceList('zerotier'), {}).then(function (res) {
		var svc = (res && res.zerotier) || {};
		var inst = svc.instances || {};
		var running = false;

		for (var name in inst)
			if (inst[name] && inst[name].running)
				running = true;

		return { running: running, enabled: svc.enabled === true };
	});
}

function globalSection() {
	var sections = uci.sections(CONF, 'zerotier') || [];

	for (var i = 0; i < sections.length; i++)
		if (sections[i]['.name'] === 'global')
			return sections[i];

	return null;
}

function networkSections() {
	return (uci.sections(CONF, 'network') || []).filter(function (s) { return s.id; });
}

function findNetwork(nwid) {
	var list = networkSections();

	for (var i = 0; i < list.length; i++)
		if (String(list[i].id).toLowerCase() === String(nwid).toLowerCase())
			return list[i];

	return null;
}

function isTrue(value) {
	return value === '1' || value === 1 || value === true || value === 'true';
}

function saveConfig() {
	return uci.save().then(function () { return uci.commit(CONF); });
}

/* ---------- view ---------- */

return view.extend({
	load: function () {
		return uci.load(CONF).then(function () {
			return serviceStatus();
		});
	},

	render: function (status) {
		var self = this;

		this.state = {
			running: !!status.running,
			enabled: !!status.enabled,
			node: null,
			networks: [],
			error: '',
			busy: false
		};

		this.statusBox = E('div', { class: 'zt-status' }, E('em', {}, _('Reading ZeroTier state…')));
		this.networksBox = E('div', { class: 'zt-networks' }, E('em', {}, _('…')));
		this.peersBox = E('div', { class: 'zt-peers' }, E('em', {}, _('…')));

		var nodeIdBox = E('div', { class: 'zt-nodeid' }, E('em', {}, _('…')));

		this.nodeIdBox = nodeIdBox;

		var joinInput = E('input', {
			class: 'cbi-input-text',
			type: 'text',
			placeholder: '8056c2e21c000001',
			spellcheck: 'false',
			maxlength: 16
		});

		var page = E('div', { class: 'cbi-map zt-page' }, [
			E('h2', { name: 'content' }, _('ZeroTier')),
			E('div', { class: 'cbi-map-descr' },
				_('ZeroTier creates a flat virtual network between devices. Manage the local node, its networks and its peers here.')),

			E('div', { class: 'zt-card' }, [
				E('div', { class: 'zt-card-head' }, [
					E('h3', {}, _('Node')),
					E('div', { class: 'zt-actions' }, [
						this.button(_('Start'), 'cbi-button-apply', function () { return self.serviceAction('start'); }),
						this.button(_('Stop'), 'cbi-button-reset', function () { return self.serviceAction('stop'); }),
						this.button(_('Restart'), 'cbi-button-action', function () { return self.serviceAction('restart'); }),
						this.button(_('Enabled at boot'), 'cbi-button-neutral', function () { return self.toggleBoot(); })
					])
				]),
				this.statusBox,
				nodeIdBox
			]),

			E('div', { class: 'zt-card' }, [
				E('div', { class: 'zt-card-head' }, [
					E('h3', {}, _('Join a network')),
					E('span', { class: 'zt-hint' }, _('16 hex characters, from my.zerotier.com'))
				]),
				E('div', { class: 'zt-joinrow' }, [
					joinInput,
					this.button(_('Join'), 'cbi-button-apply', function () {
						return self.joinNetwork(joinInput);
					})
				])
			]),

			E('div', { class: 'zt-card' }, [
				E('div', { class: 'zt-card-head' }, [
					E('h3', {}, _('Networks')),
					this.button(_('Refresh'), 'cbi-button-neutral', function () { return self.refresh(true); })
				]),
				this.networksBox
			]),

			E('div', { class: 'zt-card' }, [
				E('div', { class: 'zt-card-head' }, [
					E('h3', {}, _('Settings')),
					this.button(_('Apply'), 'cbi-button-apply', function () { return self.applySettings(); })
				]),
				E('div', { class: 'zt-field' }, [
					E('label', {}, _('Primary port')),
					E('input', {
						class: 'cbi-input-text',
						type: 'number',
						min: '1024',
						max: '65535',
						id: 'zt-port',
						value: (globalSection() && globalSection().port) || '9993'
					}),
					E('span', { class: 'zt-hint' }, _('UDP port for the tunnel, 9993 by default.'))
				])
			]),

			E('div', { class: 'zt-card' }, [
				E('div', { class: 'zt-card-head' }, [
					E('h3', {}, _('Peers')),
					this.button(_('Refresh'), 'cbi-button-neutral', function () { return self.loadPeers(); })
				]),
				this.peersBox
			]),

			E('style', {}, [
				'.zt-card{background:var(--fs-panel,inherit);border:1px solid var(--fs-border,#d6e0ee);',
				'border-radius:12px;padding:14px 16px;margin-bottom:14px}',
				'.zt-card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:10px}',
				'.zt-card-head h3{margin:0;font-size:1.05rem}',
				'.zt-actions{display:flex;gap:8px;flex-wrap:wrap}',
				'.zt-status{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;align-items:center}',
				'.zt-status dt{color:var(--fs-dim,#64748b);font-size:.92em}',
				'.zt-status dd{margin:0;font-weight:600}',
				'.zt-badge{display:inline-block;padding:2px 9px;border-radius:999px;font-size:.82em;font-weight:600;line-height:1.6}',
				'.zt-good{background:color-mix(in srgb,var(--fs-good,#15803d) 18%,transparent);color:var(--fs-good,#15803d)}',
				'.zt-warn{background:color-mix(in srgb,var(--fs-warn,#b45309) 18%,transparent);color:var(--fs-warn,#b45309)}',
				'.zt-bad{background:color-mix(in srgb,var(--fs-danger,#dc2626) 18%,transparent);color:var(--fs-danger,#dc2626)}',
				'.zt-muted{background:color-mix(in srgb,var(--fs-dim,#64748b) 16%,transparent);color:var(--fs-dim,#64748b)}',
				'.zt-nodeid{margin-top:10px;font-family:var(--fs-mono,ui-monospace),monospace;font-size:.95em;display:flex;gap:10px;align-items:center;flex-wrap:wrap}',
				'.zt-joinrow{display:flex;gap:10px;flex-wrap:wrap;align-items:center}',
				'.zt-joinrow input{flex:1 1 240px;min-width:200px;font-family:ui-monospace,monospace}',
				'.zt-hint{color:var(--fs-faint,#94a3b8);font-size:.85em}',
				'.zt-table{width:100%;border-collapse:collapse}',
				'.zt-table th,.zt-table td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--fs-border,#e2e8f0);vertical-align:middle}',
				'.zt-table th{font-size:.82em;text-transform:uppercase;letter-spacing:.03em;color:var(--fs-dim,#64748b)}',
				'.zt-table tr:last-child td{border-bottom:0}',
				'.zt-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.92em}',
				'.zt-flags{display:flex;gap:10px;flex-wrap:wrap}',
				'.zt-flags label{display:inline-flex;gap:5px;align-items:center;font-size:.9em;cursor:pointer}',
				'.zt-field{display:flex;gap:10px;align-items:center;flex-wrap:wrap}',
				'.zt-field input{max-width:140px}',
				'.zt-empty{color:var(--fs-faint,#94a3b8);font-style:italic}'
			].join(''))
		]);

		this.renderStatus();
		this.renderNetworks();

		poll.add(L.bind(function () {
			if (this.state.busy)
				return Promise.resolve();

			return this.refresh(false);
		}, this), 5);

		return this.refresh(false).then(function () {
			return self.loadPeers();
		}).then(function () {
			return page;
		});
	},

	/* ---------- rendering ---------- */

	button(label, cls, handler) {
		var btn = E('button', { class: 'cbi-button ' + cls, type: 'button' }, label);

		btn.addEventListener('click', function (ev) {
			ev.preventDefault();

			if (btn.disabled)
				return;

			btn.disabled = true;
			Promise.resolve(handler()).catch(function (err) {
				notify(String((err && err.message) || err), 'error');
			}).then(function () {
				btn.disabled = false;
			});
		});

		return btn;
	},

	renderStatus() {
		var st = this.state;
		var rows = [
			E('dt', {}, _('Service')),
			E('dd', {}, [
				st.running ? badge(_('running'), 'good') : badge(_('stopped'), 'muted'),
				' ',
				st.enabled ? badge(_('autostart on'), 'good') : badge(_('autostart off'), 'muted')
			])
		];

		if (st.node) {
			rows.push(E('dt', {}, _('Version')), E('dd', {}, st.node.version || '—'));
			rows.push(E('dt', {}, _('Online')), E('dd', {},
				st.node.online ? badge(_('yes'), 'good') : badge(_('no'), 'warn')));
			rows.push(E('dt', {}, _('UDP port')), E('dd', {}, String(st.node.port || '—')));
		}
		else if (st.error) {
			rows.push(E('dt', {}, _('Node')), E('dd', { class: 'zt-hint' }, st.error));
		}

		dom.content(this.statusBox, E('dl', { class: 'zt-status' }, rows));

		if (st.node && st.node.address) {
			var idText = st.node.address;

			dom.content(this.nodeIdBox, [
				E('span', { class: 'zt-hint' }, _('Node ID') + ':'),
				E('span', { class: 'zt-mono' }, idText),
				E('button', {
					class: 'cbi-button cbi-button-neutral',
					type: 'button',
					click: function (ev) {
						ev.preventDefault();

						try {
							navigator.clipboard.writeText(idText);
							notify(_('Node ID copied.'), 'info');
						}
						catch (e) {
							notify(idText, 'info');
						}
					}
				}, _('Copy'))
			]);
		}
		else {
			dom.content(this.nodeIdBox, '');
		}
	},

	renderNetworks() {
		var self = this;
		var nets = this.state.networks || [];

		if (!this.state.running) {
			dom.content(this.networksBox, E('p', { class: 'zt-empty' },
				_('ZeroTier is stopped — start it to see the joined networks.')));
			return;
		}

		if (!nets.length) {
			dom.content(this.networksBox, E('p', { class: 'zt-empty' },
				_('No networks yet. Join one above or add a network in the configuration below.')));
			return;
		}

		var rows = nets.map(function (net) {
			var cfg = findNetwork(net.nwid) || {};
			var status = String(net.status || '').toUpperCase();
			var addrs = (net.assignedAddresses || []).join(', ') || '—';

			var flags = FLAGS.map(function (f) {
				var box = E('input', {
					type: 'checkbox',
					'data-flag': f[0],
					'data-net': net.nwid
				});

				box.checked = isTrue(cfg[f[0]]);

				box.addEventListener('change', function () {
					return self.setFlag(net.nwid, f[0], f[1], box.checked, box);
				});

				return E('label', { title: f[1] }, [ box, ' ', f[2] ]);
			});

			return E('tr', {}, [
				E('td', {}, [
					E('div', {}, E('strong', {}, net.name || _('(unnamed)'))),
					E('div', { class: 'zt-hint zt-mono' }, shortId(net.nwid))
				]),
				E('td', {}, badge(status || '?', NET_STATUS[status] || 'muted')),
				E('td', { class: 'zt-mono' }, addrs),
				E('td', {}, E('div', { class: 'zt-flags' }, flags)),
				E('td', {}, E('button', {
					class: 'cbi-button cbi-button-remove',
					type: 'button',
					click: function (ev) {
						ev.preventDefault();
						return self.leaveNetwork(net.nwid, net.name);
					}
				}, _('Leave')))
			]);
		});

		dom.content(this.networksBox, E('table', { class: 'zt-table' }, [
			E('thead', {}, E('tr', {}, [
				E('th', {}, _('Network')),
				E('th', {}, _('Status')),
				E('th', {}, _('Addresses')),
				E('th', {}, _('Allow')),
				E('th', {}, '')
			])),
			E('tbody', {}, rows)
		]));
	},

	renderPeers(peers) {
		var list = (peers || []).slice().sort(function (a, b) {
			var rank = function (p) { return p.role === 'PLANET' ? 0 : (p.role === 'MOON' ? 1 : 2); };
			return rank(a) - rank(b) || String(a.address).localeCompare(String(b.address));
		});

		if (!list.length) {
			dom.content(this.peersBox, E('p', { class: 'zt-empty' }, _('No peers.')));
			return;
		}

		dom.content(this.peersBox, E('table', { class: 'zt-table' }, [
			E('thead', {}, E('tr', {}, [
				E('th', {}, _('Address')),
				E('th', {}, _('Role')),
				E('th', {}, _('Version')),
				E('th', {}, _('Latency')),
				E('th', {}, _('Path'))
			])),
			E('tbody', {}, list.map(function (p) {
				var path = '—';

				if (p.paths && p.paths.length && p.paths[0].address)
					path = p.paths[0].address + (p.paths[0].active ? '' : ' (' + _('passive') + ')');

				return E('tr', {}, [
					E('td', { class: 'zt-mono' }, shortId(p.address)),
					E('td', {}, badge(p.role || '?', p.role === 'LEAF' ? 'muted' : 'good')),
					E('td', {}, p.version || '—'),
					E('td', {}, formatLatency(p.latency)),
					E('td', { class: 'zt-mono zt-hint' }, path)
				]);
			}))
		]));
	},

	/* ---------- data ---------- */

	refresh(withPeers) {
		var self = this;
		var st = this.state;

		st.busy = true;

		return serviceStatus().then(function (status) {
			st.running = status.running;
			st.enabled = status.enabled;

			if (!status.running) {
				st.node = null;
				st.networks = [];
				st.error = '';
				self.renderStatus();
				self.renderNetworks();
				return;
			}

			return cliJson('info').then(function (info) {
				st.node = info.data || null;
				st.error = info.ok ? '' : (info.error || _('ZeroTier CLI is not answering.'));

				return cliJson('listnetworks');
			}).then(function (nets) {
				st.networks = (nets && nets.data) || [];
				self.renderStatus();
				self.renderNetworks();

				if (withPeers)
					return self.loadPeers();
			});
		}).catch(function (err) {
			st.error = String((err && err.message) || err);
			self.renderStatus();
		}).then(function () {
			st.busy = false;
		});
	},

	loadPeers() {
		var self = this;

		if (!this.state.running) {
			dom.content(this.peersBox, E('p', { class: 'zt-empty' }, _('ZeroTier is stopped.')));
			return Promise.resolve();
		}

		return cliJson('listpeers').then(function (res) {
			self.renderPeers((res && res.data) || []);
		});
	},

	/* ---------- actions ---------- */

	serviceAction(action) {
		var self = this;

		return execOpts(INIT, [ action ]).then(function (res) {
			if (res.code !== 0)
				throw new Error(((res.stderr || res.stdout) || _('The init script failed.')).trim());

			return new Promise(function (resolve) { setTimeout(resolve, 900); });
		}).then(function () {
			notify(_('ZeroTier: %s requested.').format(action), 'info');
			return self.refresh(true);
		});
	},

	toggleBoot() {
		var self = this;
		var action = this.state.enabled ? 'disable' : 'enable';

		return execOpts(INIT, [ action ]).then(function (res) {
			if (res.code !== 0)
				throw new Error(((res.stderr || res.stdout) || _('The init script failed.')).trim());

			notify(action === 'enable'
				? _('ZeroTier will start on boot.')
				: _('ZeroTier will not start on boot.'), 'info');

			return self.refresh(false);
		});
	},

	joinNetwork(input) {
		var self = this;
		var nwid = String(input.value || '').trim().toLowerCase();

		if (!/^[0-9a-f]{16}$/.test(nwid)) {
			notify(_('A network ID is 16 hex characters, e.g. 8056c2e21c000001.'), 'error');
			input.focus();
			return Promise.resolve();
		}

		if (findNetwork(nwid)) {
			notify(_('This network is already in the list.'), 'warning');
			return Promise.resolve();
		}

		var section = uci.add(CONF, 'network');

		uci.set(CONF, section, 'id', nwid);
		uci.set(CONF, section, 'allow_managed', '1');
		uci.set(CONF, section, 'allow_global', '0');
		uci.set(CONF, section, 'allow_default', '0');
		uci.set(CONF, section, 'allow_dns', '0');

		return saveConfig().then(function () {
			if (!self.state.running) {
				notify(_('Saved. %s will be joined when ZeroTier starts.').format(shortId(nwid)), 'info');
				return self.refresh(false);
			}

			return cliRun('join', [ nwid ]).then(function (res) {
				if (!res.ok && !/already/i.test(res.message))
					throw new Error(res.message || _('Join failed.'));

				input.value = '';
				notify(_('Joined %s.').format(shortId(nwid)), 'info');
				return new Promise(function (resolve) { setTimeout(resolve, 1200); });
			}).then(function () {
				return self.refresh(true);
			});
		});
	},

	leaveNetwork(nwid, name) {
		var self = this;

		var body = E('div', {}, [
			E('p', {}, _('Leave the network %s (%s)?').format(name || _('(unnamed)'), nwid)),
			E('p', { class: 'zt-hint' }, _('The entry is also removed from /etc/config/zerotier.'))
		]);

		ui.showModal(_('Leave network'), [
			body,
			E('div', { class: 'right' }, [
				E('button', { class: 'btn', click: ui.hideModal }, _('Cancel')),
				' ',
				E('button', {
					class: 'cbi-button cbi-button-negative',
					click: function (ev) {
						ev.preventDefault();
						ui.hideModal();

						var section = findNetwork(nwid);

						Promise.resolve(self.state.running ? cliRun('leave', [ nwid ]) : null)
							.then(function () {
								if (section)
									uci.remove(CONF, section['.name']);

								return saveConfig();
							})
							.then(function () {
								notify(_('Left %s.').format(shortId(nwid)), 'info');
								return new Promise(function (resolve) { setTimeout(resolve, 900); });
							})
							.then(function () {
								return self.refresh(true);
							})
							.catch(function (err) {
								notify(String((err && err.message) || err), 'error');
							});
					}
				}, _('Leave'))
			])
		]);
	},

	setFlag(nwid, uciKey, cliKey, value, box) {
		var self = this;
		var section = findNetwork(nwid);

		if (!section) {
			notify(_('Network %s is not in /etc/config/zerotier — set it there first.').format(shortId(nwid)), 'warning');
			box.checked = !value;
			return Promise.resolve();
		}

		uci.set(CONF, section['.name'], uciKey, value ? '1' : '0');

		return saveConfig().then(function () {
			if (!self.state.running)
				return null;

			return cliRun('set', [ nwid, cliKey + '=' + (value ? '1' : '0') ]);
		}).then(function (res) {
			if (res && !res.ok)
				throw new Error(res.message || _('The setting was not applied.'));

			notify(_('%s: %s').format(cliKey, value ? _('on') : _('off')), 'info');
		}).catch(function (err) {
			notify(String((err && err.message) || err), 'error');
			box.checked = !value;
		});
	},

	applySettings() {
		var port = parseInt((document.getElementById('zt-port') || {}).value, 10);

		if (!(port >= 1024 && port <= 65535)) {
			notify(_('Port must be between 1024 and 65535.'), 'error');
			return Promise.resolve();
		}

		var section = globalSection();
		var name = section ? section['.name'] : uci.add(CONF, 'zerotier', 'global');

		uci.set(CONF, name, 'port', String(port));

		return saveConfig().then(function () {
			notify(_('Saved. Restart ZeroTier to use port %d.').format(port), 'info');
		});
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
