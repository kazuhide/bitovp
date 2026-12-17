// Queue names are validated against @bitovp/core in the host contract test.
export const queues = [
	"encoding-orchestrator",
	"live-channel-lifecycle",
	"usage-statistics",
	"vmaf-runner",
	"feeder-manager",
	"storage-inspect",
	"vod-input-preview",
	"notify-dispatch",
	"verified-webhook-inbox",
	"startup-probe",
	"slate-normalize",
];
const control = {
	"live-channel-lifecycle": [
		"live-heartbeat-sweep",
		"heartbeat-sweep",
		'{"systemSweep":"heartbeat"}',
	],
	"slate-normalize": [
		"slate-normalize-promote",
		"slate-normalize-promote",
		'{"systemSweep":"slate"}',
	],
};
export function queueBlocked(snapshot) {
	return (
		!snapshot.complete ||
		!!snapshot.resourceOwners ||
		snapshot.unknownQueues.length > 0 ||
		snapshot.queues.length !== queues.length ||
		queues.some((name) => !snapshot.queues.some((q) => q.name === name)) ||
		snapshot.queues.some(
			(q) =>
				q.active ||
				q.stalled ||
				q.paused ||
				q.pending.some((j) => !j.controlPending),
		)
	);
}

// Take one atomic, bounded snapshot. The only permissible pending jobs are
// the two BullMQ system schedulers. A missing hash is never an idle receipt.
const inspect = `
local function pending(q, id)
  local s=q.schedule
  if not s then return false end
  local prefix="repeat:"..s[1]..":"
  if id:sub(1,#prefix)~=prefix or not id:sub(#prefix+1):match("^%d+$") then return false end
  local key=q.base..id
  local fields=redis.call("HMGET",key,"rjk","name","data","parentKey","deid")
  return fields[1]==s[1] and fields[2]==s[2] and fields[3]==s[3] and not fields[4] and not fields[5]
   and redis.call("EXISTS",key..":lock",key..":dependencies",key..":processed",key..":failed",key..":unsuccessful")==0
end
local snapshot={}
for _,q in ipairs(cjson.decode(ARGV[1])) do
  local b=q.base
  local work=0
  for _,state in ipairs({"wait","delayed","prioritized","waiting-children","repeat"}) do
    local entries
    if state=="wait" then entries=redis.call("LRANGE",b..state,0,1)
    else entries=redis.call("ZRANGE",b..state,0,1) end
    if #entries>1 then work=1 end
    for _,id in ipairs(entries) do
      if state=="repeat" then
        if not q.schedule or q.schedule[1]~=id then work=1 end
      elseif not pending(q,id) then work=1 end
    end
  end
  table.insert(snapshot,{q.name,redis.call("LLEN",b.."active"),redis.call("SCARD",b.."stalled"),
   redis.call("HEXISTS",b.."meta","paused")+redis.call("LLEN",b.."paused"),work})
end
return {redis.call("HLEN",KEYS[1]),snapshot}
`;
export async function queueSnapshot(redis) {
	const unknown = new Set();
	let cursor = "0";
	do {
		const [next, keys] = await redis.scan(
			cursor,
			"MATCH",
			"bull:*",
			"COUNT",
			1000,
		);
		for (const key of keys) {
			const name = key.split(":")[1];
			if (!queues.includes(name)) unknown.add(name);
		}
		cursor = next;
	} while (cursor !== "0");
	const [resourceOwners, rows] = await redis.eval(
		inspect,
		1,
		"bitovp:vmaf-resources:v1:{vmaf-resources}:active",
		JSON.stringify(
			queues.map((name) => ({
				name,
				base: `bull:${name}:`,
				schedule: control[name],
			})),
		),
	);
	return {
		complete: true,
		resourceOwners,
		unknownQueues: [...unknown],
		queues: rows.map(([name, active, stalled, paused, work]) => ({
			name,
			active,
			stalled,
			paused,
			pending: work ? [{ controlPending: false }] : [],
		})),
	};
}
