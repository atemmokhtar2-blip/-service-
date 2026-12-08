# Per-instance switches

Every instance of a template runs the same deployed code. A customer's edit
therefore cannot be shipped as a branch of the code that only they run: it is
a change to the shared code, plus a switch that decides whether this one
instance uses it.

`factory_instance_switches` is that switch store.

## Shape

| column | meaning |
| --- | --- |
| `instance_id` | the instance the switch belongs to |
| `switch_key` | lowercase letters, digits and `_`, 3 to 41 characters, starting with a letter |
| `switch_value` | short opaque string, at most 200 characters, no control characters |
| `source_request_id` | the edit request that introduced it, when there was one |
| `updated_by` | the admin Telegram id that set it |

One row per instance and key. Deleting the row is how a switch is turned off.

## Safe default

No row means off. `switchIsOn()` treats a missing switch, an empty value and
anything that is not `on`, `true`, `1` or `yes` as off, so an instance that
has never had a switch behaves exactly as it did before this table existed.
The instance screen appends a line only when at least one switch is on.

## Setting a switch

From Telegram, as an admin listed in `FACTORY_ADMIN_IDS`:

```
/switch XV-3F9A2C7B1D4E                     # list this instance's switches
/switch XV-3F9A2C7B1D4E audio_quality_high=on
/switch XV-3F9A2C7B1D4E audio_quality_high=off
/switch XV-3F9A2C7B1D4E audio_quality_high=delete
```

The public code identifies the instance; the admin id authorizes the change.
A customer can never set a switch.

## Reading a switch from the service that runs the bot

`GET /api/instance-switches?instance_id=<uuid>` signed with the shared
`FACTORY_SERVICE_SECRET`, using the same HMAC scheme as the factory's own
calls to the origins (`x-factory-timestamp`, `x-factory-signature`, signed
over the method, the path `/api/instance-switches` and an empty body):

```json
{ "instance_id": "…", "switches": { "audio_quality_high": "on" } }
```

Unsigned callers get 401, an unknown instance gets 404. The response carries
switches only: no tokens, no owner ids. An instance with no switches returns
`{}`.

An origin service adopts a switch with one read and one branch:

```python
switches = read_factory_switches(instance_id)      # cached, signed call
if switches.get("audio_quality_high") == "on":
    ...                                            # the requested behavior
# everything else: unchanged code path
```

Nothing in the origins calls this yet, so today the endpoint is available and
inert: adopting it is a separate, reviewed change per origin repository.

## How one request becomes one instance's behavior

1. The customer confirms the edit request.
2. The admin marks it completed on Telegram once the change is deployed.
3. The admin sets the switch on that instance's public code.
4. Only that instance reads the switch as on; every other instance of the
   template keeps the default behavior.
