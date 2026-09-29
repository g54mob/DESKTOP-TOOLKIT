using System;

/// <summary>
/// I am the portable, engine-free gameplay core of a co-op switch + door pair.
/// I hold every authoritative rule: lock state, interaction range, toggle cooldown,
/// and the on/off state the door derives from.
/// NetworkedSwitchDoor (the FishNet shim) calls me ONLY on the server, passing
/// server-computed values -- distance measured from the server's own transforms,
/// time read on the server's clock. I never see client-supplied state.
/// Because I import no UnityEngine and no FishNet, I unit-test off the network
/// via plain `new SwitchDoorDataService()`.
/// </summary>
public class SwitchDoorDataService
{
    #region private API
    const float defaultMaxInteractDist = 3f;
    const float defaultToggleCooldown = 0.5f;
    readonly float maxInteractDist;
    readonly float toggleCooldown;
    bool isOn;
    bool isLocked;
    float lastToggleTime = float.NegativeInfinity;
    #endregion
    #region Nested Type
    /// <summary> Why a toggle request was refused. `none` means accepted.
    /// Sent to the denied requester via TargetRpc so the refusal reason is typed, not a magic string. </summary>
    public enum ToggleDeny { none, locked, tooFar, cooldown }
    #endregion
    #region public API
    /// <summary> Build the rule set. The shim forwards its inspector-tuned limits here. </summary>
    public SwitchDoorDataService(float maxInteractDist = defaultMaxInteractDist, float toggleCooldown = defaultToggleCooldown)
    {
        // -> store the validated limits; all later checks read these copies
        this.maxInteractDist = maxInteractDist;
        this.toggleCooldown = toggleCooldown;
    }
    /// <summary> Read the authoritative on/off state. The door is open exactly when the switch is on. </summary>
    public bool GetIsOn() => isOn;
    /// <summary> Read the derived door state -- one rule, one place, so switch and door can never disagree. </summary>
    public bool GetIsDoorOpen() => isOn;
    /// <summary> Server-only gameplay hook: lock the switch (quest gates, power outages).
    /// The shim guards the caller with IsServer before reaching me. </summary>
    public void SetLocked(bool isLocked) => this.isLocked = isLocked;
    /// <summary> Answer whether a toggle is legal right now, WITHOUT mutating anything.
    /// Every input is server-computed; the order of checks is the anti-exploit order:
    /// state (locked) -> reach (tooFar) -> rate (cooldown). </summary>
    public bool CanToggle(float serverDistToSender, float serverNow, out ToggleDeny deny)
    {
        // -> locked beats every other consideration
        if (isLocked) { deny = ToggleDeny.locked; return false; }
        // -> reach is measured server-side; a client claiming to be closer is irrelevant
        if (serverDistToSender > maxInteractDist) { deny = ToggleDeny.tooFar; return false; }
        // -> cooldown stops toggle-spam ServerRpcs from flickering the door for all players
        if (serverNow - lastToggleTime < toggleCooldown) { deny = ToggleDeny.cooldown; return false; }
        deny = ToggleDeny.none;
        return true;
    }
    /// <summary> THE state mutation. Validate first, flip second, stamp the clock last.
    /// Returns true only when the authoritative state actually changed, so the caller
    /// knows whether to broadcast. </summary>
    public bool ServerTryToggle(float serverDistToSender, float serverNow, out ToggleDeny deny)
    {
        // -> never trust the caller: re-validate inside the mutation itself
        if (!CanToggle(serverDistToSender, serverNow, out deny)) return false;
        // -> validation passed: mutate authoritative state and arm the cooldown
        isOn = !isOn;
        lastToggleTime = serverNow;
        return true;
    }
    #endregion
    #region snapShot
    /// <summary> Dump my full state for harness tests and debugging. </summary>
    public string GetSnapShotForTest(string header = "when something happened")
    {
        return $@"
{new string('=', 4) + header + new string('=', 4)}
isOn: {isOn}
isLocked: {isLocked}
maxInteractDist: {maxInteractDist}
toggleCooldown: {toggleCooldown}
lastToggleTime: {lastToggleTime}";
    }
    #endregion
}
