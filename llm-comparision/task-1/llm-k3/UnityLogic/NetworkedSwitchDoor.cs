using FishNet.Connection;
using FishNet.Object;

using UnityEngine;

/// <summary>
/// I am the FishNet shim for a co-op switch that opens a door for ALL players.
/// I am deliberately thin: I own no rules. My SwitchDoorDataService owns the rules;
/// I only translate network traffic into server-side calls on it.
/// Flow: a client asks via RequestToggleServerRpc (no payload -- the client supplies
/// NO state). On the server I measure the distance from the server's own transforms,
/// read the server's clock, and ask the DataService to validate + mutate. On success
/// I write the SyncVar (server is the sole writer), which FishNet broadcasts to every
/// observer's HandleIsOnChanged. On denial I answer only the requester via TargetRpc.
/// </summary>
[AddComponentMenu("[PROJECT]/Network/NetworkedSwitchDoor")]
public class NetworkedSwitchDoor : NetworkBehaviour
{
    #region Inspector Fields
    [SerializeField] Field_SwitchDoor _fieldDoor;
    [SerializeField] Transform _switchAnchor;
    [SerializeField] float _maxInteractDist = 3f;
    [SerializeField] float _toggleCooldown = 0.5f;
    #endregion
    #region private API
    [SyncVar(OnChange = nameof(HandleIsOnChanged))]
    bool isOnSynced;
    SwitchDoorDataService dataService;
    /// <summary> Measure reach with the SERVER's transforms only. A null connection or
    /// missing player object means "cannot verify" -> infinite distance -> tooFar denial. </summary>
    float GetServerDistToSender(NetworkConnection sender)
    {
        // -> NetworkConnection is plain C#: `== null` is correct here.
        // -> FirstObject is a NetworkObject (UnityEngine.Object): the `!= null` overload is required.
        if (sender == null || sender.FirstObject == null) return float.MaxValue;
        return Vector3.Distance(_switchAnchor.position, sender.FirstObject.transform.position);
    }
    /// <summary> Runs on EVERY peer when the server-written SyncVar arrives.
    /// Pushes the confirmed state into display-only visuals. </summary>
    void HandleIsOnChanged(bool prev, bool next, bool asServer)
    {
        // -> prev is intentionally unused: visuals care only about the confirmed `next`
        _fieldDoor.SetDoorOpen(next);
    }
    /// <summary> Tell ONLY the requester why the server refused. Other players see nothing. </summary>
    [TargetRpc]
    void NotifyToggleDeniedTargetRpc(NetworkConnection target, SwitchDoorDataService.ToggleDeny deny)
    {
        Debug.Log($"[NetworkedSwitchDoor] toggle denied: {deny}");
    }
    #endregion
    #region public API
    /// <summary> Local player's interact entry point (called by the interact raycast on the client).
    /// Sends intent to the server and predicts nothing -- the door moves only on server confirmation. </summary>
    public void Interact()
    {
        // -> ask, don't act: zero optimistic prediction, zero client-side state change
        RequestToggleServerRpc();
    }
    /// <summary> Server-authoritative toggle. Runs ONLY on the server.
    /// RequireOwnership = false because the switch is a shared world object -- any co-op
    /// player may use it, and validation (not ownership) is the security boundary. </summary>
    [ServerRpc(RequireOwnership = false)]
    public void RequestToggleServerRpc(NetworkConnection sender = null)
    {
        // -> validate + mutate against the portable core using server-computed inputs only
        if (dataService.ServerTryToggle(GetServerDistToSender(sender), Time.time, out var deny))
        {
            // -> sole writer rule: only the server writes the SyncVar; FishNet broadcasts it
            isOnSynced = dataService.GetIsOn();
        }
        else
        {
            // -> refused: feedback goes to the requester alone
            NotifyToggleDeniedTargetRpc(sender, deny);
        }
    }
    /// <summary> Server-only lock control for quest/power systems. Clients silently no-op. </summary>
    public void ServerSetLocked(bool isLocked)
    {
        // -> authority guard: a client must never reach the DataService's mutation surface
        if (!IsServer) return;
        dataService.SetLocked(isLocked);
    }
    #endregion
    #region Unity Life Cycle
    void Awake()
    {
        // -> build the portable core from inspector-tuned limits; every peer holds an
        //    instance, but only the server's instance is ever asked to mutate
        dataService = new SwitchDoorDataService(_maxInteractDist, _toggleCooldown);
    }
    public override void OnStartClient()
    {
        base.OnStartClient();
        // -> late joiners: apply the already-synced state -- OnChange only fires on FUTURE changes
        _fieldDoor.SetDoorOpen(isOnSynced);
    }
    #endregion
}
