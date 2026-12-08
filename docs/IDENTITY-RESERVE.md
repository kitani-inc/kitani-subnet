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

Unmeasured/offline capacity, missing position units, unused usage budget, version
penalties and recovered debt are not redistributed. Version penalties and refund debt
apply after a recipient's capacity award includes its reserve share. The 75/25 budget
ceilings and 70%-of-funded-usage limit remain unchanged. Hotkey splitting still shares
one owner readiness allowance under the existing policy.

Signed reports retain `identity_withheld_micro_usd` (gross withholding from ineligible
miners) and add `identity_redistributed_micro_usd` plus the activation epoch. The actual
remaining burn is always `burn_micro_usd`. Existing signed reports are immutable.

This applies to the current transition allocation and any roster epoch waiting for
coverage. Once a demand-sized roster is active, its fixed per-position accounting
applies instead; its unearned units are not redistributed. It does not modify the
owner lock, chain burn/recycle mode, validator mappings or any historical signature.
