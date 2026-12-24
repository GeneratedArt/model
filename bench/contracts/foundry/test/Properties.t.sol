// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {GenArtFactory} from "../src/GenArtFactory.sol";
import {GenArtProject} from "../src/GenArtProject.sol";
import {RoyaltySplitter} from "../src/RoyaltySplitter.sol";

contract Refuses {
    receive() external payable {
        revert("refused");
    }
}

/// Calls mint again while the first mint is forwarding its proceeds.
contract ReentrantReceiver {
    GenArtProject public project;
    uint256 public price;
    bytes4 public innerError;

    function arm(GenArtProject p, uint256 price_) external {
        project = p;
        price = price_;
    }

    receive() external payable {
        if (address(project) == address(0)) return;
        (bool ok, bytes memory ret) = address(project).call{value: price}(abi.encodeCall(project.mint, ()));
        // Only a refused inner call may continue, so the outer mint exposes the guard's error.
        require(!ok, "reentered");
        innerError = bytes4(ret);
    }
}

contract PropertiesTest is Test {
    address constant STEWARD = address(0xA11CE);
    address constant PLATFORM = address(0xBEEF);
    address constant ARTIST = address(0xCAFE);
    address constant MINTER = address(0xD00D);

    function _create(uint256 bps, uint256 size, uint256 price)
        internal
        returns (GenArtFactory f, GenArtProject p, RoyaltySplitter s)
    {
        f = new GenArtFactory(STEWARD, PLATFORM);
        vm.prank(STEWARD);
        (address pa, address sa) = f.createProject("N", "S", "slug", ARTIST, bps, size, price, "bundle");
        (p, s) = (GenArtProject(pa), RoyaltySplitter(payable(sa)));
    }

    function _mint(GenArtProject p, address who, uint256 price) internal returns (uint256) {
        vm.deal(who, price);
        vm.prank(who);
        return p.mint{value: price}();
    }

    // ---------------------------------------------------------------- arithmetic

    function testFuzz_splitConservesBalance(uint128 balance, bool withGallery) public {
        vm.assume(balance > 0);
        (,, RoyaltySplitter s) = _create(750, 1, 1);
        address gallery = address(0xC0FFEE);
        if (withGallery) {
            vm.prank(STEWARD);
            s.setExhibitedAt(gallery);
        }
        vm.deal(address(s), balance);
        s.release();
        assertEq(ARTIST.balance + PLATFORM.balance + gallery.balance, balance);
        assertEq(address(s).balance, 0);
        assertEq(ARTIST.balance, uint256(balance) * 8500 / 10_000);
        assertEq(gallery.balance, withGallery ? uint256(balance) * 500 / 10_000 : 0);
    }

    function testFuzz_exactPriceOnly(uint96 price, uint96 sent) public {
        vm.assume(price != sent);
        (, GenArtProject p, RoyaltySplitter s) = _create(750, 2, price);
        vm.deal(MINTER, sent);
        vm.prank(MINTER);
        vm.expectRevert(GenArtProject.WrongPrice.selector);
        p.mint{value: sent}();
        assertEq(p.totalMinted(), 0);
        assertEq(_mint(p, MINTER, price), 0);
        assertEq(address(s).balance, price);
    }

    function testFuzz_royaltyIsSignalOnly(uint128 salePrice, uint16 bps) public {
        (, GenArtProject p, RoyaltySplitter s) = _create(bps, 1, 1);
        (address receiver, uint256 amount) = p.royaltyInfo(0, salePrice);
        assertEq(receiver, address(s));
        assertEq(amount, uint256(salePrice) * bps / 10_000);
        assertEq(address(s).balance, 0, "a royalty quote moves nothing");
    }

    function test_deviation_royaltyInfoOverflowReverts() public {
        (, GenArtProject p,) = _create(750, 1, 1);
        vm.expectRevert();
        p.royaltyInfo(0, type(uint256).max);
    }

    // ---------------------------------------------------------------- roles

    function testFuzz_onlyStewardCreates(address caller) public {
        vm.assume(caller != STEWARD);
        GenArtFactory f = new GenArtFactory(STEWARD, PLATFORM);
        vm.startPrank(caller);
        vm.expectRevert(GenArtFactory.NotSteward.selector);
        f.createProject("N", "S", "slug", ARTIST, 750, 1, 1, "bundle");
        vm.expectRevert(GenArtFactory.NotSteward.selector);
        f.setSteward(caller);
        vm.stopPrank();
    }

    function test_stewardChangeDoesNotMoveExistingGovernor() public {
        (GenArtFactory f,, RoyaltySplitter s) = _create(750, 1, 1);
        vm.prank(STEWARD);
        f.setSteward(address(0x1234));
        assertEq(f.steward(), address(0x1234));
        assertEq(s.governor(), STEWARD);
    }

    function test_metadataIsArtistOnlyAndOnce() public {
        (, GenArtProject p,) = _create(750, 1, 1);
        _mint(p, MINTER, 1);
        assertEq(p.tokenURI(0), "ipfs://bundle/0.json");
        vm.prank(STEWARD);
        vm.expectRevert(GenArtProject.NotArtist.selector);
        p.setMetadataCID("x");
        vm.startPrank(ARTIST);
        p.setMetadataCID("");
        p.setMetadataCID("metadata");
        vm.expectRevert(GenArtProject.AlreadyFinalized.selector);
        p.setMetadataCID("other");
        vm.stopPrank();
        assertEq(p.tokenURI(0), "ipfs://metadata/0.json");
        assertEq(p.bundleCID(), "bundle");
        vm.expectRevert(bytes("NONEXISTENT"));
        p.tokenURI(1);
    }

    function test_galleryIsGovernorOnlyAndOnce() public {
        (,, RoyaltySplitter s) = _create(750, 1, 1);
        vm.expectRevert(RoyaltySplitter.NotGovernor.selector);
        s.setExhibitedAt(address(1));
        vm.startPrank(STEWARD);
        s.setExhibitedAt(address(0));
        s.setExhibitedAt(address(0x61));
        vm.expectRevert(RoyaltySplitter.AlreadySet.selector);
        s.setExhibitedAt(address(0x62));
        vm.stopPrank();
    }

    function test_zeroSupplyNeverMints() public {
        (, GenArtProject p,) = _create(750, 0, 0);
        vm.expectRevert(GenArtProject.SoldOut.selector);
        p.mint();
    }

    // ---------------------------------------------------------------- reentrancy

    function test_reentryIsRefusedByTheGuard() public {
        ReentrantReceiver r = new ReentrantReceiver();
        GenArtProject p = new GenArtProject("N", "S", "slug", ARTIST, address(r), 750, 5, 1, "bundle");
        r.arm(p, 1);
        vm.deal(address(r), 10);
        _mint(p, MINTER, 1);
        assertEq(r.innerError(), GenArtProject.Reentrancy.selector);
        assertEq(p.totalMinted(), 1);
        assertEq(p.balanceOf(address(r)), 0);
    }

    /// The owner is the caller but names someone else as `from`. Without the check the balances of
    /// two uninvolved parties would change.
    function test_ownerCannotNameAnotherSender() public {
        (, GenArtProject p,) = _create(750, 2, 1);
        _mint(p, MINTER, 1);
        _mint(p, ARTIST, 1);
        vm.prank(MINTER);
        vm.expectRevert(GenArtProject.NotOwner.selector);
        p.transferFrom(ARTIST, address(0xE0A), 0);
        assertEq(p.balanceOf(ARTIST), 1);
        assertEq(p.ownerOf(0), MINTER);
    }

    // ---------------------------------------------------------------- characterised deviations
    // These pass when the pinned contract still deviates. A failure means the product changed and
    // the conformance report must be revisited.

    function test_deviation_missingErc721Functions() public {
        (, GenArtProject p,) = _create(750, 1, 1);
        _mint(p, MINTER, 1);
        assertTrue(p.supportsInterface(0x80ac58cd), "claims ERC-721");
        bytes[5] memory calls = [
            abi.encodeWithSignature("approve(address,uint256)", ARTIST, 0),
            abi.encodeWithSignature("setApprovalForAll(address,bool)", ARTIST, true),
            abi.encodeWithSignature("getApproved(uint256)", 0),
            abi.encodeWithSignature("isApprovedForAll(address,address)", MINTER, ARTIST),
            abi.encodeWithSignature("safeTransferFrom(address,address,uint256)", MINTER, ARTIST, 0)
        ];
        for (uint256 i = 0; i < calls.length; i++) {
            vm.prank(MINTER);
            (bool ok, bytes memory ret) = address(p).call(calls[i]);
            assertFalse(ok);
            assertEq(ret.length, 0, "no such function");
        }
    }

    function test_deviation_unknownTokenAndZeroOwnerDoNotRevert() public {
        (, GenArtProject p,) = _create(750, 1, 1);
        assertEq(p.ownerOf(999), address(0));
        assertEq(p.balanceOf(address(0)), 0);
    }

    function test_deviation_royaltyAboveSalePriceAccepted() public {
        (, GenArtProject p,) = _create(20_000, 1, 1);
        (, uint256 amount) = p.royaltyInfo(0, 100);
        assertEq(amount, 200);
    }

    function test_deviation_onePayeeCanBlockEveryRelease() public {
        RoyaltySplitter s = new RoyaltySplitter(address(new Refuses()), PLATFORM, STEWARD);
        vm.deal(address(s), 10_000);
        vm.expectRevert(RoyaltySplitter.TransferFailed.selector);
        s.release();
        assertEq(address(s).balance, 10_000);
        assertEq(PLATFORM.balance, 0);
    }

    function test_deviation_duplicateSlugAccepted() public {
        (GenArtFactory f, GenArtProject first,) = _create(750, 1, 1);
        vm.prank(STEWARD);
        (address second,) = f.createProject("N", "S", "slug", ARTIST, 750, 1, 1, "bundle");
        assertTrue(second != address(first));
        assertEq(GenArtProject(second).slug(), first.slug());
    }
}
