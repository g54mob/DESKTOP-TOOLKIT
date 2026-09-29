/// <summary>
/// I am the portable, engine-free rule-holder for one networked door switch. I decide whether an
/// activation request is accepted -- one-shot latch plus a cooldown window -- and I am the ONLY
/// place that decision gets made. NetworkedDoorSwitch (UnityLogic) never inlines this logic; it
/// only calls into me on the server and broadcasts my answer through a SyncVar. Because I take no
/// UnityEngine dependency I am testable via plain `new DoorSwitchDataService()`, off the network.
/// </summary>
public class DoorSwitchDataService
{
    #region private API
    float activationCooldownSec;
    float lastActivationServerTime = float.NegativeInfinity;
    bool isDoorOpen;
    #endregion
    #region public API
    /// <summary> Sets the cooldown window. Called once by the server before any activation
    /// request is processed. </summary>
    public void Build(float activationCooldownSec) => this.activationCooldownSec = activationCooldownSec;

    /// <summary> Validates and applies one activation request against serverTimeNow. Rejects if
    /// the door is already open (one-shot switch) or the cooldown has not elapsed yet. Returns
    /// whether the request was accepted so the caller knows whether to broadcast a change. </summary>
    public bool TryActivateSwitch(float serverTimeNow)
    {
        if (!CanActivate(serverTimeNow)) return false;
        // -> accept: latch the door open and stamp the activation time
        isDoorOpen = true;
        lastActivationServerTime = serverTimeNow;
        return true;
    }

    /// <summary> True only while the door is still closed AND the cooldown window has fully
    /// elapsed since the last accepted activation. </summary>
    public bool CanActivate(float serverTimeNow) => !isDoorOpen && (serverTimeNow - lastActivationServerTime) >= activationCooldownSec;

    /// <summary> Current authoritative door state, as last decided by TryActivateSwitch. </summary>
    public bool IsDoorOpen() => isDoorOpen;
    #endregion
    #region snapShot
    /// <summary> Minimal snapshot for terminal/log-based testing. This demo lives outside any
    /// numbered phase folder, so it skips the project's Phase{X}LOG utility (which is not present
    /// here) and formats inline instead -- a real phase would route this through PhaseXLOG. </summary>
    public string GetSnapShotForTest(string header = "when something happened")
    {
        return $@"
{new string('=', 4)}{header}{new string('=', 4)}
isDoorOpen={isDoorOpen}, lastActivationServerTime={lastActivationServerTime}, activationCooldownSec={activationCooldownSec}";
    }
    #endregion
}
