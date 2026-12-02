// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Stand-ins for HyperEVM's system contracts, for tests. Their runtime code is copied to the real system
///         addresses (0x3333…3333, 0x…0803, 0x…080F) so the custody contract runs unchanged.

/// @notice CoreWriter: records every action, as HyperCore would see it.
contract MockCoreWriter {
    struct Action {
        address user;
        bytes data;
    }

    Action[] internal _actions;

    event RawAction(address indexed user, bytes data);

    function sendRawAction(bytes calldata data) external {
        _actions.push(Action(msg.sender, data));
        emit RawAction(msg.sender, data);
    }

    function count() external view returns (uint256) {
        return _actions.length;
    }

    function actionAt(uint256 i) external view returns (address user, bytes memory data) {
        Action storage a = _actions[i];
        return (a.user, a.data);
    }
}

/// @notice The withdrawable precompile: one settable answer for every account (a 32-byte call has selector 0, which no
///         setter here has, so it reaches the fallback).
contract MockWithdrawable {
    uint64 public value;

    function set(uint64 v) external {
        value = v;
    }

    fallback(bytes calldata) external returns (bytes memory) {
        return abi.encode(value);
    }
}

/// @notice The account margin summary precompile: one settable answer for every account.
contract MockMarginSummary {
    int64 public accountValue;
    uint64 public marginUsed;
    uint64 public ntlPos;
    int64 public rawUsd;

    function set(int64 av, uint64 mu, uint64 ntl, int64 raw) external {
        (accountValue, marginUsed, ntlPos, rawUsd) = (av, mu, ntl, raw);
    }

    fallback(bytes calldata) external returns (bytes memory) {
        return abi.encode(accountValue, marginUsed, ntlPos, rawUsd);
    }
}

interface IERC20Pull {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @notice Circle's CoreDepositWallet: takes the USDC and records who it credits.
contract MockCoreDepositWallet {
    address public immutable usdc;
    address public lastFrom;
    uint256 public lastAmount;
    uint32 public lastDex;

    constructor(address usdc_) {
        usdc = usdc_;
    }

    function deposit(uint256 amount, uint32 destinationDex) external {
        require(IERC20Pull(usdc).transferFrom(msg.sender, address(this), amount));
        (lastFrom, lastAmount, lastDex) = (msg.sender, amount, destinationDex);
    }
}

/// @notice The bridge's gateway router: takes the USDC (as the gateway would escrow it) and records the transfer.
contract MockGatewayRouter {
    address public immutable usdc;
    address public lastTo;
    address public lastRefundTo;
    uint256 public lastAmount;
    uint256 public lastValue;
    bytes public lastData;

    constructor(address usdc_) {
        usdc = usdc_;
    }

    function getGateway(address) external view returns (address) {
        return address(this);
    }

    function inbox() external view returns (address) {
        return address(this);
    }

    /// @notice The inbox's submission fee: 1 wei per byte here.
    function calculateRetryableSubmissionFee(uint256 dataLength, uint256) external pure returns (uint256) {
        return dataLength;
    }

    function outboundTransferCustomRefund(
        address token,
        address refundTo,
        address to,
        uint256 amount,
        uint256,
        uint256,
        bytes calldata data
    ) external payable returns (bytes memory) {
        require(token == usdc, "token");
        require(IERC20Pull(token).transferFrom(msg.sender, address(this), amount));
        (lastTo, lastRefundTo, lastAmount, lastValue, lastData) = (to, refundTo, amount, msg.value, data);
        return "";
    }
}
