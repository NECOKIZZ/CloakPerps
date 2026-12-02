// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC20Min {
    function balanceOf(address) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
}

/// @notice HyperEVM's CoreWriter system contract (0x3333…3333). An action runs as the calling contract's HyperCore
///         account, after the EVM block, and the EVM call succeeds whether or not HyperCore accepts it.
interface ICoreWriter {
    function sendRawAction(bytes calldata data) external;
}

/// @notice Circle's CoreDepositWallet on HyperEVM: USDC in, credited to the caller's HyperCore account on the dex
///         named (0 is the main perp dex).
interface ICoreDepositWallet {
    function deposit(uint256 amount, uint32 destinationDex) external;
}

/// @notice The parent-chain side of an Arbitrum Orbit token bridge (Elysium settles to HyperEVM).
interface IGatewayRouter {
    function getGateway(address token) external view returns (address);
    function inbox() external view returns (address);
    function outboundTransferCustomRefund(
        address token,
        address refundTo,
        address to,
        uint256 amount,
        uint256 maxGas,
        uint256 gasPriceBid,
        bytes calldata data
    ) external payable returns (bytes memory);
}

/// @notice The bridge's inbox on the parent chain: what a retryable ticket's submission costs.
interface IInbox {
    function calculateRetryableSubmissionFee(uint256 dataLength, uint256 baseFee) external view returns (uint256);
}

/// @notice The pool's Hyperliquid account, held by a contract on HyperEVM (SPEC.md section 9).
///
///         This contract *is* the account: HyperCore runs every CoreWriter action it sends as its own. No key can
///         withdraw from it. What it does, and nothing else:
///         1. approves trade-only agents (a new one waits `agentDelay`; a revoke is immediate);
///         2. moves USDC it holds on HyperEVM into the account (anyone);
///         3. moves USDC out of the account back to HyperEVM, never below a floor that keeps the open positions
///            margined (the operator; anyone once the account holds no position);
///         4. sends what came out to the Elysium pool over the canonical bridge, and nowhere else (anyone).
///
///         HyperCore actions are asynchronous: they land after this block, and a refused one fails silently. So the
///         contract never reads back an action's result. It only bounds what it asks for, from the read precompiles.
contract PoolCustody {
    // ---- HyperEVM system addresses ----
    address public constant CORE_WRITER = 0x3333333333333333333333333333333333333333;
    address public constant WITHDRAWABLE_PRECOMPILE = 0x0000000000000000000000000000000000000803;
    address public constant MARGIN_SUMMARY_PRECOMPILE = 0x000000000000000000000000000000000000080F;

    bytes4 internal constant ACTION_SPOT_SEND = 0x01000006;
    bytes4 internal constant ACTION_USD_CLASS_TRANSFER = 0x01000007;
    bytes4 internal constant ACTION_ADD_API_WALLET = 0x01000009;

    /// @notice A revoked agent's slot is handed to this address. Nobody holds its key (it's a hash, not a key).
    address public constant REVOKED = address(uint160(uint256(keccak256("cloakperps.custody.revoked"))));
    /// @notice The shortest delay a new agent can wait.
    uint64 public constant MIN_AGENT_DELAY = 1 days;
    /// @notice A bridge transfer's least L2 gas, and the calldata size its submission fee is checked for: a transfer
    ///         sent with less can't run by itself on Elysium and would wait for someone to redeem it by hand.
    uint256 public constant MIN_BRIDGE_GAS = 300_000;
    uint256 public constant BRIDGE_DATA = 1_000;
    /// @notice After a release, the operator alone bridges for this long; then anyone may (if the operator is gone).
    uint256 public constant BRIDGE_GRACE = 1 days;

    // ---- Fixed at deploy ----
    IERC20Min public immutable usdc;
    /// @notice USDC's token index on HyperCore, and its system address (USDC sent there lands on HyperEVM).
    uint64 public immutable usdcToken;
    address public immutable usdcSystem;
    /// @notice Circle's CoreDepositWallet, or zero to move USDC into HyperCore by sending it to `usdcSystem`.
    ICoreDepositWallet public immutable coreDeposit;
    /// @notice HyperCore spot units per usd6 (USDC's spot wei has 8 decimals: 100).
    uint64 public immutable weiPerUsd6;
    /// @notice The canonical bridge's router on HyperEVM, and the Elysium pool: the only place money goes.
    IGatewayRouter public immutable router;
    address public immutable pool;
    uint64 public immutable agentDelay;
    /// @notice What stays in the account per dollar of open notional, bps: `release` never goes below it.
    uint16 public immutable keepBps;

    // ---- Roles ----
    address public admin;
    address public pendingAdmin;
    /// @notice May release USDC from the account (to the pool only) while it holds positions.
    address public operator;

    struct Proposal {
        address agent;
        uint64 readyAt;
    }

    /// @notice Agents waiting out the delay, by name ("" is the account's main agent).
    mapping(string => Proposal) public proposals;
    /// @notice The agent each name holds now, as far as this contract has asked HyperCore.
    mapping(string => address) public agents;

    /// @notice USDC released from the account that hasn't been bridged to the pool yet, usd6. It's owed to the pool
    ///         and kept apart from deposits waiting to go into the account.
    uint256 public owedToPool;
    /// @notice What `release` has asked for in this block: HyperCore's state the precompiles read lags our actions
    ///         by a block, so several releases in one block are counted together.
    uint64 public releasedInBlock;
    uint256 public releaseBlock;
    /// @notice When `release` was last called.
    uint256 public releasedAt;

    event AgentProposed(string name, address agent, uint64 readyAt);
    event AgentApproved(string name, address agent);
    event AgentRevoked(string name, address agent);
    event Deposited(uint256 usd6);
    event Released(uint256 usd6, address by);
    event Bridged(uint256 usd6);
    event OperatorSet(address operator);
    event AdminProposed(address admin);
    event AdminAccepted(address admin);

    error Unauthorized();
    error BadParams();
    error NotReady();
    error AboveFloor();
    error Nothing();
    error PrecompileFailed();

    struct Config {
        IERC20Min usdc;
        uint64 usdcToken;
        address usdcSystem;
        ICoreDepositWallet coreDeposit;
        uint64 weiPerUsd6;
        IGatewayRouter router;
        address pool;
        uint64 agentDelay;
        uint16 keepBps;
        address admin;
        address operator;
        /// @notice The first agent, approvable by anyone as soon as the account exists on HyperCore (no wait).
        address firstAgent;
        string firstAgentName;
    }

    constructor(Config memory c) {
        if (
            address(c.usdc) == address(0) || c.usdcSystem == address(0) || address(c.router) == address(0)
                || c.pool == address(0) || c.admin == address(0) || c.agentDelay < MIN_AGENT_DELAY || c.weiPerUsd6 == 0
                || c.keepBps < 500 || c.keepBps > 10_000
        ) revert BadParams();
        usdc = c.usdc;
        usdcToken = c.usdcToken;
        usdcSystem = c.usdcSystem;
        coreDeposit = c.coreDeposit;
        weiPerUsd6 = c.weiPerUsd6;
        router = c.router;
        pool = c.pool;
        agentDelay = c.agentDelay;
        keepBps = c.keepBps;
        admin = c.admin;
        operator = c.operator;
        if (c.firstAgent != address(0)) {
            proposals[c.firstAgentName] = Proposal(c.firstAgent, uint64(block.timestamp));
            emit AgentProposed(c.firstAgentName, c.firstAgent, uint64(block.timestamp));
        }
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert Unauthorized();
        _;
    }

    // ------------------------------------------------------------------------------------------------------------
    // Agents: trade-only keys. They can place and cancel orders; they can never withdraw.
    // ------------------------------------------------------------------------------------------------------------

    /// @notice A new agent for `name`, usable after `agentDelay`. Replaces any proposal waiting for that name.
    function proposeAgent(string calldata name, address agent) external onlyAdmin {
        if (agent == address(0) || agent == REVOKED) revert BadParams();
        uint64 readyAt = uint64(block.timestamp) + agentDelay;
        proposals[name] = Proposal(agent, readyAt);
        emit AgentProposed(name, agent, readyAt);
    }

    /// @notice Approves a proposed agent once its wait is over. Anyone may call it. Re-callable: HyperCore drops the
    ///         action silently if the account doesn't exist yet, so it can simply be sent again.
    function approveAgent(string calldata name) external {
        Proposal memory p = proposals[name];
        if (p.agent == address(0)) revert Nothing();
        if (block.timestamp < p.readyAt) revert NotReady();
        agents[name] = p.agent;
        _send(abi.encodePacked(ACTION_ADD_API_WALLET, abi.encode(p.agent, name)));
        emit AgentApproved(name, p.agent);
    }

    /// @notice Revokes `name`'s agent at once (a leaked key), and drops any proposal for it. Hyperliquid replaces
    ///         the agent a name holds when another is approved under it, so the slot goes to `REVOKED`.
    function revokeAgent(string calldata name) external onlyAdmin {
        address was = agents[name];
        delete proposals[name];
        agents[name] = REVOKED;
        _send(abi.encodePacked(ACTION_ADD_API_WALLET, abi.encode(REVOKED, name)));
        emit AgentRevoked(name, was);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Money in: USDC on HyperEVM into the account
    // ------------------------------------------------------------------------------------------------------------

    /// @notice USDC this contract holds that isn't owed to the pool: what `deposit` would put into the account.
    function depositable() public view returns (uint256) {
        uint256 bal = usdc.balanceOf(address(this));
        return bal > owedToPool ? bal - owedToPool : 0;
    }

    /// @notice Moves every depositable dollar into the account's perp balance. Anyone may call it: USDC sent here on
    ///         HyperEVM, or arriving from Elysium over the bridge, goes in this way.
    function deposit() external {
        uint256 amount = depositable();
        if (amount == 0) revert Nothing();
        if (address(coreDeposit) != address(0)) {
            // Circle's route credits the perp dex directly.
            usdc.approve(address(coreDeposit), amount);
            coreDeposit.deposit(amount, 0);
        } else {
            // The linked-token route lands in spot, then moves to perp.
            require(usdc.transfer(usdcSystem, amount));
            _send(abi.encodePacked(ACTION_USD_CLASS_TRANSFER, abi.encode(uint64(amount), true)));
        }
        emit Deposited(amount);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Money out: the account to HyperEVM, then to the Elysium pool, and nowhere else
    // ------------------------------------------------------------------------------------------------------------

    /// @notice The most `release` may ask for now, usd6: what HyperCore says is withdrawable, less `keepBps` of the
    ///         open notional, less what was already asked for in this block.
    function releasable() public view returns (uint256) {
        // Withdrawable already leaves the margin open positions use; the floor keeps more on top of it.
        (, , uint64 ntlPos, ) = _marginSummary();
        uint256 w = _withdrawable();
        uint256 keep = uint256(ntlPos) * keepBps / 10_000;
        uint256 asked = releaseBlock == block.number ? releasedInBlock : 0;
        return w > keep + asked ? w - keep - asked : 0;
    }

    /// @notice Moves `usd6` out of the account to this contract on HyperEVM, owed to the pool. The operator may call
    ///         it at any time; anyone may once the account holds no position (a market wound down, or the float
    ///         returning in full). It never takes the account below its floor.
    function release(uint64 usd6) external {
        if (usd6 == 0) revert Nothing();
        if (msg.sender != operator) {
            (, , uint64 ntlPos, ) = _marginSummary();
            if (ntlPos != 0) revert Unauthorized();
        }
        if (usd6 > releasable()) revert AboveFloor();
        if (releaseBlock != block.number) (releaseBlock, releasedInBlock) = (block.number, 0);
        releasedInBlock += usd6;
        owedToPool += usd6;
        releasedAt = block.timestamp;
        // Perp to spot, then spot USDC to its system address, which credits this contract on HyperEVM.
        _send(abi.encodePacked(ACTION_USD_CLASS_TRANSFER, abi.encode(usd6, false)));
        _send(abi.encodePacked(ACTION_SPOT_SEND, abi.encode(usdcSystem, usdcToken, usd6 * weiPerUsd6)));
        emit Released(usd6, msg.sender);
    }

    /// @notice Sends what's owed to the pool (as much of it as has arrived on HyperEVM) to the Elysium pool over the
    ///         canonical bridge, paying the bridge's fee (`msg.value`). The destination is fixed. The operator may call
    ///         it at any time; anyone may once BRIDGE_GRACE has passed since the last release. The fee can't be set too
    ///         low to run on Elysium by itself (at least MIN_BRIDGE_GAS, and the inbox's submission fee).
    function bridgeOut(uint256 maxGas, uint256 gasPriceBid, uint256 maxSubmissionCost) external payable {
        if (msg.sender != operator && block.timestamp < releasedAt + BRIDGE_GRACE) revert Unauthorized();
        if (maxGas < MIN_BRIDGE_GAS || gasPriceBid == 0) revert BadParams();
        if (maxSubmissionCost < IInbox(router.inbox()).calculateRetryableSubmissionFee(BRIDGE_DATA, block.basefee)) revert BadParams();
        if (msg.value < maxSubmissionCost + maxGas * gasPriceBid) revert BadParams();
        uint256 bal = usdc.balanceOf(address(this));
        uint256 amount = owedToPool < bal ? owedToPool : bal;
        if (amount == 0) revert Nothing();
        owedToPool -= amount;
        usdc.approve(router.getGateway(address(usdc)), amount);
        router.outboundTransferCustomRefund{value: msg.value}(
            address(usdc), pool, pool, amount, maxGas, gasPriceBid, abi.encode(maxSubmissionCost, bytes(""))
        );
        emit Bridged(amount);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Roles
    // ------------------------------------------------------------------------------------------------------------

    function setOperator(address o) external onlyAdmin {
        operator = o;
        emit OperatorSet(o);
    }

    function proposeAdmin(address a) external onlyAdmin {
        pendingAdmin = a;
        emit AdminProposed(a);
    }

    function acceptAdmin() external {
        if (msg.sender != pendingAdmin) revert Unauthorized();
        admin = pendingAdmin;
        pendingAdmin = address(0);
        emit AdminAccepted(admin);
    }

    // ------------------------------------------------------------------------------------------------------------

    /// @notice The account's margin summary on the main perp dex: value, margin used, open notional, raw USD (usd6).
    function marginSummary() external view returns (int64, uint64, uint64, int64) {
        return _marginSummary();
    }

    function _marginSummary() internal view returns (int64 accountValue, uint64 marginUsed, uint64 ntlPos, int64 rawUsd) {
        (bool ok, bytes memory out) = MARGIN_SUMMARY_PRECOMPILE.staticcall{gas: 17_500}(abi.encode(uint32(0), address(this)));
        if (!ok || out.length < 128) revert PrecompileFailed();
        return abi.decode(out, (int64, uint64, uint64, int64));
    }

    function _withdrawable() internal view returns (uint256) {
        (bool ok, bytes memory out) = WITHDRAWABLE_PRECOMPILE.staticcall{gas: 7_500}(abi.encode(address(this)));
        if (!ok || out.length < 32) revert PrecompileFailed();
        return abi.decode(out, (uint64));
    }

    function _send(bytes memory action) internal {
        ICoreWriter(CORE_WRITER).sendRawAction(action);
    }
}
