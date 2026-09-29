using FishNet.Object;
using FishNet.Connection;

using UnityEngine;

/// <summary> I am a server-authoritative networked interactable -- a switch that opens a shared
/// door for every player in co-op. I hold zero gameplay rules myself: all validation and cooldown
/// logic lives in DoorSwitchDataService (portable, engine-free, unit-testable via `new`). Any
/// client calls SendActivate() when a player interacts; the server alone runs it through the
/// DataService, and the SyncVar broadcasts the accepted result to every peer, including late
/// joiners. Clients never write door state directly -- they only ever read it via the SyncVar
/// callback. </summary>
[AddComponentMenu("[PROJECT]/Network/NetworkedDoorSwitch")]
public class NetworkedDoorSwitch : NetworkBehaviour
{
    #region Inspector Fields
    [SerializeField] float _activationCooldownSec = 2f;
    [SerializeField] Animator _doorAnimator;
    #endregion
    #region private API
    // -> in a real project this value lives in phase-All/2-Data/Enums/CoreLogic/GlobalEnumsAll.cs
    // (AnimParamType); declared locally here since this demo sits outside the phase structure
    enum AnimParamType { isDoorOpen }

    // -> authoritative rules -- built on the server only, see OnStartServer below
    DoorSwitchDataService doorSwitchDataService;

    [SyncVar(OnChange = nameof(HandleDoorOpenChanged))]
    bool _isDoorOpen;

    /// <summary> Runs on every peer (host, server, clients, late joiners) whenever the SyncVar
    /// changes. Updates visuals only -- the authoritative decision already happened on the
    /// server, this never re-derives or re-validates it. </summary>
    void HandleDoorOpenChanged(bool prev, bool next, bool asServer) => UpdateVisuals(next);

    void UpdateVisuals(bool isOpen)
    {
        // -> toggle animator bool via enum, never a magic string
        _doorAnimator.SetBool(AnimParamType.isDoorOpen.ToString(), isOpen);
    }
    #endregion
    #region public API
    /// <summary> Any client (owner or not, so every co-op player can use the shared switch) asks
    /// the server to activate it. The body runs ONLY on the server -- validation is delegated
    /// entirely to DoorSwitchDataService, the client's own belief about door state is never
    /// trusted or read here. </summary>
    [ServerRpc(RequireOwnership = false)]
    public void SendActivate(NetworkConnection sender = null)
    {
        // -> server-side validation + mutation lives in the portable DataService, not here
        bool wasAccepted = doorSwitchDataService.TryActivateSwitch(Time.time);
        if (!wasAccepted) return; // -> reject: already open, or still on cooldown
        _isDoorOpen = true; // -> SyncVar auto-broadcasts to all clients via HandleDoorOpenChanged
    }
    #endregion
    #region Unity Life Cycle
    public override void OnStartServer()
    {
        base.OnStartServer();
        // -> build the authoritative DataService on the server only; clients never own game rules
        doorSwitchDataService = new DoorSwitchDataService();
        doorSwitchDataService.Build(_activationCooldownSec);
    }
    #endregion
}
