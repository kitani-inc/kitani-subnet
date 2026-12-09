# Reallocate the identity-withheld capacity reserve

The signed reports for epochs 415895 and 415896 assigned 78.65% and 77.06% to the
owner/burn destination. Respectively, $103.78 and $96.71 of pool-valued capacity had
been withheld from identity-ineligible miners. Validator logs submitted those exact
weights. No scored hotkey was missing from the registry during the investigation.
The earlier epoch 415894 assigned 17.38% to burn.

Bittensor's current emission-share calculation discounts a subnet by `1-MinerBurned`
before applying its emission gate. Burning or recycling the owner-directed incentive
both count. See https://www.bittensor.com/docs/concepts/emissions#subnet-emission-shares.
This operational interaction was missed by the earlier withholding policy.

`KITANI_IDENTITY_REDISTRIBUTE_FROM_EPOCH` enables a targeted correction for unsigned
epochs at or after its value. The capacity amount withheld because identity evidence
is missing or incomplete is distributed proportionally to the existing earned capacity
of miners whose successful liveness samples are **all** identity-eligible. No identity
approval is created, no excluded miner receives capacity, and no usage reward increases.
If no recipient qualifies, the reserve remains burned. Rounding dust also remains burned.

Under the identity-only policy, unmeasured or offline capacity, missing position
units, unused usage budget, version penalties, and recovered debt stay at UID 0. Version penalties and refund debt
apply after a recipient's capacity award includes its reserve share. The 75/25 budget
ceilings and 70%-of-funded-usage limit remain unchanged. Hotkey splitting still shares
one readiness allowance, now per **person** (one Sumsub identity, see `subnet_verified_persons` in
[PAID-CAPACITY.md](PAID-CAPACITY.md#verification-counts-per-person)) rather than per coldkey.

Signed reports retain `identity_withheld_micro_usd` (gross withholding from ineligible
miners) and add `identity_redistributed_micro_usd` plus the activation epoch. The actual
remaining burn is always `burn_micro_usd`. Existing signed reports are immutable.

The identity-only redistribution applies to the transition allocation and any roster epoch waiting for
coverage. Once a demand-sized roster is active, its fixed per-position accounting
applies instead; its unearned units are not redistributed. It does not modify the
owner lock, chain burn/recycle mode, validator mappings or any historical signature.

## Roll unused budget into verified capacity

Set `KITANI_CAPACITY_ROLLOVER_FROM_EPOCH` on the scoring gateway to the first earning
epoch using this policy. Choose a future epoch before it opens. The gateway requires
the capacity transition and miner-version policy to be active by then. Leaving the
setting empty keeps the previous policy. This is a gateway-only change.

Settlement first calculates the existing base awards and funded usage. Each hotkey
earns at most 70% of its eligible funded usage, subject to the existing 25% network
usage budget and version adjustments. The gateway splits the remaining unallocated
microdollars in proportion to eligible miners’ verified capacity scores. It uses
integer largest-remainder rounding, with hotkey order breaking exact ties.

A recipient must have a bound owner, positive uptime, pass the integrity gate, and
have a positive measured capacity score. Every successful liveness observation in
the earning epoch must explicitly confirm identity and a signed agreement and report
a miner version at or above the reward minimum. Missing or mixed evidence excludes
the miner from the rollover. Capacity comes from repeated joint GPU work, matched
serving measurements, or a verified assignment when the paid roster is active.
Readiness or customer spend alone cannot qualify a miner.

If nobody qualifies, the residual goes to UID 0. Refund recovery is deducted from
each miner’s total award after allocation and also goes to UID 0. The ledger keeps
the original usage award separate so future refunds recover the correct amount.

The signed reward summary records `capacity_rollover_eligible`, `capacity_rollover_basis`,
`capacity_rollover_status`, `capacity_rollover_from_epoch`, and `capacity_rollover_micro_usd`.
The rollover is already included in `capacity_micro_usd`. Historical signed epochs
retain their original weights.
