UPDATE routing_rules SET priority = priority + 3
WHERE id NOT IN ('default-block-bt','default-block-mail','default-block-private');

INSERT OR IGNORE INTO routing_rules
 (id, priority, name, enabled, outbound_tag, protocols_json, ports, domains_json, ips_json, remark, created_at, updated_at)
VALUES
 ('default-block-bt', 1, '禁止 BT 下载', 1, 'block', '["bittorrent"]', '', '[]', '[]',
  '默认基础规则：拦截 BitTorrent 协议流量', CAST(unixepoch('subsec')*1000 AS INTEGER), CAST(unixepoch('subsec')*1000 AS INTEGER)),
 ('default-block-mail', 2, '禁止邮件端口 (SMTP)', 1, 'block', '[]', '25,465,587,2525', '[]', '[]',
  '默认基础规则：拦截常用邮件发送端口（25/465/587/2525）', CAST(unixepoch('subsec')*1000 AS INTEGER), CAST(unixepoch('subsec')*1000 AS INTEGER)),
 ('default-block-private', 3, '禁止局域网与私有地址', 1, 'block', '[]', '',
  '["localhost","domain:local","domain:lan"]', '["0.0.0.0/8","10.0.0.0/8","100.64.0.0/10","127.0.0.0/8","169.254.0.0/16","172.16.0.0/12","192.0.0.0/24","192.168.0.0/16","224.0.0.0/4","240.0.0.0/4","::1/128","fc00::/7","fe80::/10"]',
  '默认基础规则：拦截局域网、本机回环及私有保留 IP 段（无需 GeoData 即可生效）', CAST(unixepoch('subsec')*1000 AS INTEGER), CAST(unixepoch('subsec')*1000 AS INTEGER));

INSERT OR IGNORE INTO routing_rule_nodes(rule_id, node_id)
SELECT r.id, n.id FROM routing_rules r CROSS JOIN nodes n
WHERE r.id IN ('default-block-bt','default-block-mail','default-block-private');

CREATE TRIGGER attach_default_routing_rules AFTER INSERT ON nodes
BEGIN
 INSERT OR IGNORE INTO routing_rule_nodes(rule_id, node_id)
 SELECT id, NEW.id FROM routing_rules WHERE id IN ('default-block-bt','default-block-mail','default-block-private');
END;
