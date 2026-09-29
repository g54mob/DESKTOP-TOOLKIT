using UnityEngine;

/// <summary>
/// I am the display-only door visuals for the networked switch.
/// NetworkedSwitchDoor calls SetDoorOpen after a server-confirmed state change, and I
/// slide the door leaf toward the open pose. I read no input, talk to no network, and
/// decide nothing -- I only show what the server has already decided.
/// </summary>
[AddComponentMenu("[PROJECT]/Network/Field_SwitchDoor")]
public class Field_SwitchDoor : MonoBehaviour
{
    public Transform _doorLeaf;
    public Vector3 _openLocalOffset = new Vector3(0f, 2.5f, 0f);
    public float _slideSpeed = 2f;
    #region private API
    bool isOpen;
    Vector3 closedLocalPos;
    #endregion
    #region public API
    /// <summary> Record the server-confirmed pose; Update does the actual sliding each frame. </summary>
    public void SetDoorOpen(bool isOpen)
    {
        // -> store intent only; the motion below is pure presentation
        this.isOpen = isOpen;
    }
    #endregion
    #region Unity Life Cycle
    void Awake()
    {
        // -> capture the authored closed pose so `open` is always relative to it
        closedLocalPos = _doorLeaf.localPosition;
    }
    void Update()
    {
        // -> hot path: plain arithmetic, no LINQ, no allocation
        Vector3 target = isOpen ? closedLocalPos + _openLocalOffset : closedLocalPos;
        _doorLeaf.localPosition = Vector3.MoveTowards(_doorLeaf.localPosition, target, _slideSpeed * Time.deltaTime);
    }
    #endregion
}
